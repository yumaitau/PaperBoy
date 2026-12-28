use anyhow::{anyhow, Context, Result};
use reqwest::blocking::Client as HttpClient;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::redirect::Policy as RedirectPolicy;
use reqwest::Method;
use serde_json::{json, Value};
use std::io::Read;
use std::time::Duration;

const MAX_REDIRECTS: usize = 10;
const MAX_RESPONSE_BYTES: usize = 20 * 1024 * 1024;
const MAX_IDEMPOTENCY_KEY_BYTES: usize = 256;
pub const DEFAULT_TIMEOUT_SECONDS: u64 = 30;
pub const MAX_TIMEOUT_SECONDS: u64 = 86_400;

fn redirect_policy() -> RedirectPolicy {
    RedirectPolicy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            attempt.error("stopped after 10 redirects")
        } else if attempt.url().scheme() != "http" && attempt.url().scheme() != "https" {
            attempt.error("refusing redirect to non-HTTP(S) URL")
        } else if !attempt.url().username().is_empty() || attempt.url().password().is_some() {
            attempt.error("refusing redirect containing embedded credentials")
        } else if attempt
            .previous()
            .iter()
            .any(|previous| previous.scheme() == "https")
            && attempt.url().scheme() != "https"
        {
            attempt.error("refusing redirect from HTTPS to non-HTTPS URL")
        } else if attempt
            .previous()
            .iter()
            .any(|previous| attempt.url().origin() != previous.origin())
        {
            attempt.error("refusing cross-host redirect")
        } else {
            attempt.follow()
        }
    })
}

#[derive(Debug)]
pub struct PaperBoyClient {
    api_key: String,
    base_url: String,
    http: HttpClient,
}

impl PaperBoyClient {
    #[cfg(test)]
    pub fn new(base_url: &str, api_key: &str) -> Result<Self> {
        Self::with_timeout(base_url, api_key, Duration::from_secs(DEFAULT_TIMEOUT_SECONDS))
    }

    pub fn with_timeout(base_url: &str, api_key: &str, timeout: Duration) -> Result<Self> {
        if timeout.is_zero() || timeout > Duration::from_secs(MAX_TIMEOUT_SECONDS) {
            return Err(anyhow!(
                "Timeout must be between 1 and {MAX_TIMEOUT_SECONDS} seconds"
            ));
        }
        Ok(Self {
            api_key: require_secret(api_key, "PAPERBOY_API_KEY")?,
            base_url: endpoint_base(base_url)?,
            http: HttpClient::builder()
                .timeout(timeout)
                .redirect(redirect_policy())
                .build()
                .context("Could not build the PaperBoy HTTP client")?,
        })
    }

    pub fn get(&self, path: &str) -> Result<Value> {
        self.exchange(Method::GET, path, None, None, "application/json")
    }

    pub fn send_json(&self, method: Method, path: &str, body: &Value) -> Result<Value> {
        self.exchange(
            method,
            path,
            Some(body.to_string()),
            None,
            "application/json",
        )
    }

    pub fn send_text(
        &self,
        method: Method,
        path: &str,
        body: String,
        content_type: &str,
    ) -> Result<Value> {
        self.exchange(method, path, Some(body), None, content_type)
    }

    /// Post something that a retry with the same key does not repeat.
    pub fn send_once(
        &self,
        path: &str,
        body: &Value,
        idempotency_key: Option<&str>,
    ) -> Result<Value> {
        self.exchange(
            Method::POST,
            path,
            Some(body.to_string()),
            idempotency_key,
            "application/json",
        )
    }

    pub fn exchange(
        &self,
        method: Method,
        path: &str,
        body: Option<String>,
        idempotency_key: Option<&str>,
        content_type: &str,
    ) -> Result<Value> {
        let url = self.url(path)?;
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", self.api_key))
                .context("PaperBoy API key is not a valid HTTP header value")?,
        );
        let validated_content_type = validate_content_type(content_type)?;
        if body.is_some() {
            headers.insert(CONTENT_TYPE, validated_content_type);
        }
        if let Some(key) = idempotency_key {
            let validated = require_secret(key, "Idempotency-Key")?;
            if validated.len() > MAX_IDEMPOTENCY_KEY_BYTES {
                return Err(anyhow!(
                    "Idempotency-Key must be at most {MAX_IDEMPOTENCY_KEY_BYTES} visible ASCII characters"
                ));
            }
            headers.insert(
                "Idempotency-Key",
                HeaderValue::from_str(&validated)
                    .context("Idempotency key is not a valid HTTP header")?,
            );
        }

        let mut request = self.http.request(method, url).headers(headers);
        if let Some(body) = body {
            request = request.body(body);
        }

        let response = request
            .send()
            .context("PaperBoy could not be reached")?;
        let status = response.status();
        if response
            .content_length()
            .is_some_and(|len| len > MAX_RESPONSE_BYTES as u64)
        {
            return Err(anyhow!(
                "PaperBoy response exceeded {MAX_RESPONSE_BYTES} bytes"
            ));
        }
        let mut bytes = Vec::new();
        response
            .take((MAX_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .context("Could not read PaperBoy response body")?;
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err(anyhow!(
                "PaperBoy response exceeded {MAX_RESPONSE_BYTES} bytes"
            ));
        }
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let parsed = if text.is_empty() {
            json!({ "ok": status.is_success(), "status": status.as_u16() })
        } else {
            serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }))
        };

        if !status.is_success() {
            return Err(anyhow!(
                "PaperBoy returned HTTP {status}: {}",
                serde_json::to_string_pretty(&parsed).unwrap_or(text)
            ));
        }

        Ok(parsed)
    }

    fn url(&self, path: &str) -> Result<reqwest::Url> {
        if path.is_empty()
            || path != path.trim()
            || path.contains("://")
            || path.starts_with("//")
            || path.contains('\\')
            || path.contains('#')
            || path.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
        {
            return Err(anyhow!("PaperBoy path must be relative to PAPERBOY_BASE_URL"));
        }
        let base = self
            .base_url
            .parse::<reqwest::Url>()
            .context("PaperBoy base URL is invalid")?;
        let joined = base
            .join(path.trim_start_matches('/'))
            .context("PaperBoy path is invalid")?;
        if joined.origin() != base.origin() || !joined.path().starts_with(base.path()) {
            return Err(anyhow!("PaperBoy path must stay on PAPERBOY_BASE_URL"));
        }
        Ok(joined)
    }
}

pub fn endpoint_base(value: &str) -> Result<String> {
    if value.is_empty()
        || value != value.trim()
        || value.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
    {
        return Err(anyhow!(
            "PAPERBOY_BASE_URL must not contain leading/trailing whitespace or control characters"
        ));
    }
    let url = reqwest::Url::parse(value).context("PAPERBOY_BASE_URL must be an absolute HTTP(S) URL")?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(anyhow!("PAPERBOY_BASE_URL must be HTTP or HTTPS"));
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err(anyhow!("PAPERBOY_BASE_URL must include a hostname"));
    }
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
    {
        return Err(anyhow!(
            "PAPERBOY_BASE_URL must not include credentials, query, or fragment"
        ));
    }
    let mut rendered = url.to_string();
    if !rendered.ends_with('/') {
        rendered.push('/');
    }
    Ok(rendered)
}

fn require_secret(value: &str, name: &str) -> Result<String> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(anyhow!(
            "{name} must contain only visible ASCII characters without whitespace or control characters"
        ));
    }
    Ok(value.to_string())
}

fn validate_content_type(value: &str) -> Result<HeaderValue> {
    if value.is_empty()
        || value != value.trim()
        || value.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
    {
        return Err(anyhow!(
            "Content-Type must be non-empty without leading/trailing whitespace or control characters"
        ));
    }
    HeaderValue::from_str(value).context("Invalid Content-Type")
}

pub fn json_object(pairs: Vec<(&str, Option<Value>)>) -> Value {
    let mut map = serde_json::Map::new();
    for (key, value) in pairs {
        if let Some(value) = value {
            map.insert(key.to_string(), value);
        }
    }
    Value::Object(map)
}

#[cfg(test)]
mod tests {
    use super::{endpoint_base, json_object, require_secret};
    use serde_json::json;

    #[test]
    fn endpoint_base_rejects_credentials_and_normalizes_slash() {
        assert_eq!(
            endpoint_base("https://paperboy.example").unwrap(),
            "https://paperboy.example/"
        );
        assert!(endpoint_base("https://user:secret@paperboy.example").is_err());
        assert!(endpoint_base("file:///tmp").is_err());
        assert!(endpoint_base(" https://paperboy.example").is_err());
        assert!(endpoint_base("https://paperboy.example\r\n").is_err());
        assert!(endpoint_base("https://:443").is_err());
    }

    #[test]
    fn api_key_must_be_unpadded() {
        assert!(require_secret(" pb_test_x", "PAPERBOY_API_KEY").is_err());
        assert_eq!(
            require_secret("pb_test_x", "PAPERBOY_API_KEY").unwrap(),
            "pb_test_x"
        );
    }

    #[test]
    fn json_object_omits_absent_fields() {
        assert_eq!(
            json_object(vec![
                ("name", Some(json!("Morning edition"))),
                ("html", None),
            ]),
            json!({"name": "Morning edition"})
        );
    }

    #[test]
    fn client_url_rejects_cross_origin_paths() {
        let client = super::PaperBoyClient::new("https://paperboy.example", "pb_test_x").unwrap();
        assert_eq!(
            client.url("/api/v1/emails").unwrap().as_str(),
            "https://paperboy.example/api/v1/emails"
        );
        assert!(client.url("https://evil.example/steal").is_err());
        assert!(require_secret("pb_test_x\r\nX-Injected: 1", "PAPERBOY_API_KEY").is_err());

        let prefixed =
            super::PaperBoyClient::new("https://paperboy.example/subpath", "pb_test_x").unwrap();
        assert_eq!(
            prefixed.url("/api/v1/emails").unwrap().as_str(),
            "https://paperboy.example/subpath/api/v1/emails"
        );
        assert!(prefixed.url("/../escape").is_err());
        assert!(prefixed.url("https://paperboy.example/other").is_err());
        assert!(prefixed.url("//evil.example/steal").is_err());
        assert!(prefixed.url("/api/v1/emails\r\nX-Injected: 1").is_err());
        assert!(prefixed.url("").is_err());
        assert!(prefixed.url(" /api/v1/emails").is_err());
        assert!(prefixed.url("/\\\\evil.example/steal").is_err());
        assert!(prefixed.url("/api/v1/emails#fragment").is_err());
    }

    #[test]
    fn with_timeout_validates_bounds() {
        assert!(super::PaperBoyClient::with_timeout(
            "https://paperboy.example",
            "pb_test_x",
            std::time::Duration::from_secs(0),
        )
        .is_err());
        assert!(super::PaperBoyClient::with_timeout(
            "https://paperboy.example",
            "pb_test_x",
            std::time::Duration::from_secs(super::MAX_TIMEOUT_SECONDS + 1),
        )
        .is_err());
        assert!(super::PaperBoyClient::with_timeout(
            "https://paperboy.example",
            "pb_test_x",
            std::time::Duration::from_secs(60),
        )
        .is_ok());
    }

    #[test]
    fn exchange_rejects_padded_or_empty_idempotency_key() {
        let client = super::PaperBoyClient::new("https://paperboy.example", "pb_test_x").unwrap();
        assert!(client
            .send_once("/api/v1/emails", &json!({}), Some(" padded-key "))
            .is_err());
        assert!(client.send_once("/api/v1/emails", &json!({}), Some("")).is_err());
        assert!(client.send_once("/api/v1/emails", &json!({}), Some("bad\x07key")).is_err());
        assert!(client.send_once("/api/v1/emails", &json!({}), Some("has space")).is_err());
        assert!(client.send_once("/api/v1/emails", &json!({}), Some("café")).is_err());
        let oversized = "k".repeat(super::MAX_IDEMPOTENCY_KEY_BYTES + 1);
        assert!(client.send_once("/api/v1/emails", &json!({}), Some(&oversized)).is_err());
        assert!(require_secret("pb_test with space", "PAPERBOY_API_KEY").is_err());
        assert!(require_secret("pb_test_café", "PAPERBOY_API_KEY").is_err());
    }

    #[test]
    fn exchange_rejects_empty_padded_or_control_content_type() {
        let client = super::PaperBoyClient::new("https://paperboy.example", "pb_test_x").unwrap();
        for bad in ["", "   ", " application/json", "application/json\t", "text/csv\r\nX: 1"] {
            assert!(
                client
                    .send_text(reqwest::Method::POST, "/api/v1/suppressions/import", "email\n".to_string(), bad)
                    .is_err(),
                "expected invalid content_type {bad:?} to fail"
            );
        }
        assert!(super::validate_content_type("application/json; charset=utf-8").is_ok());
    }
}
