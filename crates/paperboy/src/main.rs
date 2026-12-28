mod client;
#[cfg(test)]
mod command_tests;

use anyhow::{Context, Result};
use clap::{Args, Parser, Subcommand};
use client::{json_object, PaperBoyClient, DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS};
use reqwest::Method;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

const MAX_REQUEST_FILE_BYTES: u64 = 25 * 1024 * 1024;

#[derive(Parser)]
#[command(
    name = "paperboy",
    about = "Call the PaperBoy HTTP API with a bearer key.",
    long_about = "Tenant and environment come only from PAPERBOY_API_KEY. Protocol timestamps stay UTC."
)]
struct Cli {
    #[arg(long, env = "PAPERBOY_API_KEY", hide_env_values = true)]
    api_key: String,
    #[arg(long, env = "PAPERBOY_BASE_URL")]
    base_url: String,
    #[arg(long, default_value_t = DEFAULT_TIMEOUT_SECONDS, value_parser = clap::value_parser!(u64).range(1..=MAX_TIMEOUT_SECONDS))]
    timeout: u64,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Queue and inspect emails.
    Email {
        #[command(subcommand)]
        command: EmailCommand,
    },
    /// Store and preview templates.
    Template {
        #[command(subcommand)]
        command: TemplateCommand,
    },
    /// Manage audiences.
    Audience {
        #[command(subcommand)]
        command: AudienceCommand,
    },
    /// Manage audience contacts.
    Contact {
        #[command(subcommand)]
        command: ContactCommand,
    },
    /// Create and control broadcasts.
    Broadcast {
        #[command(subcommand)]
        command: BroadcastCommand,
    },
    /// Manage suppressions.
    Suppression {
        #[command(subcommand)]
        command: SuppressionCommand,
    },
    /// Read or configure the signed webhook.
    Webhook {
        #[command(subcommand)]
        command: WebhookCommand,
    },
    /// Inspect and update outbound providers.
    Provider {
        #[command(subcommand)]
        command: ProviderCommand,
    },
    /// Read or override organization send-rate limits.
    RateLimits {
        #[command(subcommand)]
        command: RateLimitCommand,
    },
    /// Read or update open tracking.
    OpenTracking {
        #[command(subcommand)]
        command: OpenTrackingCommand,
    },
    /// Call any documented route.
    Api(ApiArgs),
}

#[derive(Subcommand)]
enum EmailCommand {
    /// Queue one email.
    Send(EmailSendArgs),
    /// Read one email and its status.
    Get { id: String },
    /// List what happened to one email, in order.
    Events { id: String },
    /// Queue up to 100 emails from a file with a JSON array.
    Batch {
        file: PathBuf,
        /// Repeating the same file with the same key does not send it twice.
        #[arg(long)]
        idempotency_key: Option<String>,
    },
}

#[derive(Args)]
struct EmailSendArgs {
    #[arg(long)]
    data: Option<String>,
    #[arg(long)]
    from: String,
    #[arg(long)]
    html: Option<String>,
    #[arg(long)]
    html_file: Option<PathBuf>,
    #[arg(long)]
    idempotency_key: Option<String>,
    #[arg(long)]
    subject: Option<String>,
    #[arg(long)]
    template_id: Option<String>,
    #[arg(long)]
    text: Option<String>,
    #[arg(long, required = true)]
    to: Vec<String>,
}

#[derive(Subcommand)]
enum TemplateCommand {
    /// List templates.
    List,
    /// Read one template.
    Get { id: String },
    /// Create a template as a draft.
    Create(TemplateWriteArgs),
    /// Change a template. A published one changes at once.
    Update {
        id: String,
        #[command(flatten)]
        args: TemplateWriteArgs,
    },
    /// Publish a template, which a broadcast needs before it can use it.
    Publish { id: String },
    /// Delete a template.
    Delete { id: String },
    /// Render a template with data, without sending it.
    Preview {
        id: String,
        #[arg(long, default_value = "{}")]
        data: String,
    },
}

#[derive(Args)]
struct TemplateWriteArgs {
    #[arg(long)]
    html: Option<String>,
    #[arg(long)]
    html_file: Option<PathBuf>,
    #[arg(long)]
    name: Option<String>,
    #[arg(long)]
    required_variables: Vec<String>,
    #[arg(long)]
    subject: Option<String>,
    #[arg(long)]
    text: Option<String>,
}

#[derive(Subcommand)]
enum AudienceCommand {
    /// List audiences.
    List,
    /// Read one audience.
    Get { id: String },
    /// Create an audience.
    Create { name: String },
    /// Rename an audience.
    Update { id: String, name: String },
    /// Delete an audience and its contacts.
    Delete { id: String },
}

#[derive(Subcommand)]
enum ContactCommand {
    /// List an audience's contacts.
    List { audience_id: String },
    /// Read one contact.
    Get {
        audience_id: String,
        contact_id: String,
    },
    /// Add a contact to an audience.
    Add {
        audience_id: String,
        email: String,
        #[arg(long)]
        name: Option<String>,
    },
    /// Change a contact.
    Update {
        audience_id: String,
        contact_id: String,
        #[arg(long)]
        email: Option<String>,
        #[arg(long)]
        name: Option<String>,
    },
    /// Delete a contact.
    Delete {
        audience_id: String,
        contact_id: String,
    },
    /// Add contacts from a CSV file with an email column, and a name column if you like.
    Import {
        audience_id: String,
        file: PathBuf,
    },
}

#[derive(Subcommand)]
enum BroadcastCommand {
    /// List broadcasts.
    List,
    /// Read one broadcast and its progress.
    Get { id: String },
    /// Send a published template to an audience, now or at --scheduled-for.
    Create(BroadcastCreateArgs),
    /// Change a broadcast that has not reached anybody.
    Update {
        id: String,
        #[command(flatten)]
        args: BroadcastUpdateArgs,
    },
    /// Pause a broadcast that is going out.
    Pause { id: String },
    /// Go on with a paused broadcast.
    Resume { id: String },
    /// Stop a broadcast for good.
    Cancel { id: String },
}

#[derive(Args)]
struct BroadcastCreateArgs {
    #[arg(long)]
    audience_id: String,
    #[arg(long)]
    from: String,
    /// Repeating the command with the same key does not create a second one.
    #[arg(long)]
    idempotency_key: Option<String>,
    #[arg(long)]
    name: String,
    #[arg(long)]
    scheduled_for: Option<String>,
    #[arg(long)]
    template_id: String,
}

#[derive(Args)]
struct BroadcastUpdateArgs {
    #[arg(long)]
    audience_id: Option<String>,
    #[arg(long)]
    from: Option<String>,
    #[arg(long)]
    html: Option<String>,
    #[arg(long)]
    html_file: Option<PathBuf>,
    #[arg(long)]
    name: Option<String>,
    #[arg(long)]
    scheduled_for: Option<String>,
    #[arg(long)]
    subject: Option<String>,
    #[arg(long)]
    template_id: Option<String>,
}

#[derive(Subcommand)]
enum SuppressionCommand {
    /// List addresses that nothing is sent to.
    List {
        /// ID of the last suppression already listed, to continue from there.
        #[arg(long)]
        after: Option<String>,
        #[arg(long)]
        limit: Option<u32>,
        #[arg(long)]
        query: Option<String>,
        #[arg(long)]
        reason: Option<String>,
    },
    /// Read one entry.
    Get { id: String },
    /// Add an address. The reason is manual, unsubscribed, bounced, or complained.
    Create {
        email: String,
        reason: String,
    },
    /// Change the address or reason of an entry.
    Update {
        id: String,
        #[arg(long)]
        email: Option<String>,
        #[arg(long)]
        reason: Option<String>,
    },
    /// Take an address off the list, so that it can be mailed again.
    Delete { id: String },
    /// Add addresses from a CSV file with email and reason columns.
    Import { file: PathBuf },
}

#[derive(Subcommand)]
enum WebhookCommand {
    /// List webhooks.
    Get,
    /// Create the only webhook, or change its address. Its secret is shown only the first time.
    Configure { url: String },
}

#[derive(Subcommand)]
enum ProviderCommand {
    /// Read which provider sends, and whether it is ready.
    Get,
    /// Change provider settings with a JSON object.
    Update { body: String },
    /// Test the connection to a provider.
    Test { provider: String },
}

#[derive(Subcommand)]
enum RateLimitCommand {
    /// Read the limits.
    Get,
    /// Set how many emails a minute may be queued, or "null" for the default.
    Update {
        #[arg(long)]
        live: Option<String>,
        #[arg(long)]
        test: Option<String>,
    },
}

#[derive(Subcommand)]
enum OpenTrackingCommand {
    /// Read whether opens are tracked.
    Get,
    /// Turn open tracking on or off.
    Update {
        #[arg(action = clap::ArgAction::Set)]
        enabled: bool,
    },
}

#[derive(Args)]
struct ApiArgs {
    method: String,
    path: String,
    #[arg(long)]
    body: Option<String>,
    #[arg(long)]
    body_file: Option<PathBuf>,
    #[arg(long, default_value = "application/json")]
    content_type: String,
    #[arg(long)]
    idempotency_key: Option<String>,
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let client = PaperBoyClient::with_timeout(
        &cli.base_url,
        &cli.api_key,
        Duration::from_secs(cli.timeout),
    )?;
    print_json(&dispatch(&client, cli.command)?)
}

fn dispatch(client: &PaperBoyClient, command: Command) -> Result<Value> {
    match command {
        Command::Email { command } => email(client, command),
        Command::Template { command } => template(client, command),
        Command::Audience { command } => audience(client, command),
        Command::Contact { command } => contact(client, command),
        Command::Broadcast { command } => broadcast(client, command),
        Command::Suppression { command } => suppression(client, command),
        Command::Webhook { command } => webhook(client, command),
        Command::Provider { command } => provider(client, command),
        Command::RateLimits { command } => rate_limits(client, command),
        Command::OpenTracking { command } => open_tracking(client, command),
        Command::Api(args) => api(client, args),
    }
}

fn email(client: &PaperBoyClient, command: EmailCommand) -> Result<Value> {
    match command {
        EmailCommand::Send(args) => {
            let to = if args.to.len() == 1 {
                json!(args.to[0])
            } else {
                json!(args.to)
            };
            let body = if let Some(template_id) = args.template_id {
                if args.subject.is_some()
                    || args.html.is_some()
                    || args.html_file.is_some()
                    || args.text.is_some()
                {
                    anyhow::bail!(
                        "Do not combine --template-id with --subject, --html, --html-file, or --text"
                    );
                }
                json_object(vec![
                    ("from", Some(json!(args.from))),
                    ("to", Some(to)),
                    ("template_id", Some(json!(template_id))),
                    ("data", optional_json(args.data)?),
                ])
            } else {
                if args.data.is_some() {
                    anyhow::bail!("--data can only be used with --template-id");
                }
                let html = optional_file_or_text(args.html, args.html_file)?;
                json_object(vec![
                    ("from", Some(json!(args.from))),
                    ("to", Some(to)),
                    ("subject", args.subject.map(|value| json!(value))),
                    ("html", html.map(|value| json!(value))),
                    ("text", args.text.map(|value| json!(value))),
                ])
            };
            client.send_once("/api/v1/emails", &body, args.idempotency_key.as_deref())
        }
        EmailCommand::Get { id } => {
            client.get(&format!("/api/v1/emails/{}", require_path_segment(&id, "email ID")?))
        }
        EmailCommand::Events { id } => client.get(&format!(
            "/api/v1/emails/{}/events",
            require_path_segment(&id, "email ID")?
        )),
        EmailCommand::Batch {
            file,
            idempotency_key,
        } => client.send_once(
            "/api/v1/emails/batch",
            &read_json_file(&file)?,
            idempotency_key.as_deref(),
        ),
    }
}

fn template(client: &PaperBoyClient, command: TemplateCommand) -> Result<Value> {
    match command {
        TemplateCommand::List => client.get("/api/v1/templates"),
        TemplateCommand::Get { id } => {
            client.get(&format!("/api/v1/templates/{}", require_path_segment(&id, "template ID")?))
        }
        TemplateCommand::Create(args) => client.send_json(
            Method::POST,
            "/api/v1/templates",
            &template_body(args)?,
        ),
        TemplateCommand::Update { id, args } => client.send_json(
            Method::PATCH,
            &format!("/api/v1/templates/{}", require_path_segment(&id, "template ID")?),
            &template_body(args)?,
        ),
        TemplateCommand::Publish { id } => client.exchange(
            Method::POST,
            &format!("/api/v1/templates/{}/publish", require_path_segment(&id, "template ID")?),
            None,
            None,
            "application/json",
        ),
        TemplateCommand::Delete { id } => client.exchange(
            Method::DELETE,
            &format!("/api/v1/templates/{}", require_path_segment(&id, "template ID")?),
            None,
            None,
            "application/json",
        ),
        TemplateCommand::Preview { id, data } => client.send_json(
            Method::POST,
            &format!("/api/v1/templates/{}/preview", require_path_segment(&id, "template ID")?),
            &json!({ "data": parse_json(&data, "--data")? }),
        ),
    }
}

fn template_body(args: TemplateWriteArgs) -> Result<Value> {
    let html = optional_file_or_text(args.html, args.html_file)?;
    Ok(json_object(vec![
        ("name", args.name.map(|value| json!(value))),
        ("subject", args.subject.map(|value| json!(value))),
        ("html", html.map(|value| json!(value))),
        ("text", args.text.map(|value| json!(value))),
        (
            "required_variables",
            if args.required_variables.is_empty() {
                None
            } else {
                Some(json!(args.required_variables))
            },
        ),
    ]))
}

fn audience(client: &PaperBoyClient, command: AudienceCommand) -> Result<Value> {
    match command {
        AudienceCommand::List => client.get("/api/v1/audiences"),
        AudienceCommand::Get { id } => {
            client.get(&format!("/api/v1/audiences/{}", require_path_segment(&id, "audience ID")?))
        }
        AudienceCommand::Create { name } => {
            client.send_json(Method::POST, "/api/v1/audiences", &json!({ "name": name }))
        }
        AudienceCommand::Update { id, name } => client.send_json(
            Method::PATCH,
            &format!("/api/v1/audiences/{}", require_path_segment(&id, "audience ID")?),
            &json!({ "name": name }),
        ),
        AudienceCommand::Delete { id } => client.exchange(
            Method::DELETE,
            &format!("/api/v1/audiences/{}", require_path_segment(&id, "audience ID")?),
            None,
            None,
            "application/json",
        ),
    }
}

fn contact(client: &PaperBoyClient, command: ContactCommand) -> Result<Value> {
    match command {
        ContactCommand::List { audience_id } => client.get(&format!(
            "/api/v1/audiences/{}/contacts",
            require_path_segment(&audience_id, "audience ID")?
        )),
        ContactCommand::Get {
            audience_id,
            contact_id,
        } => client.get(&format!(
            "/api/v1/audiences/{}/contacts/{}",
            require_path_segment(&audience_id, "audience ID")?,
            require_path_segment(&contact_id, "contact ID")?
        )),
        ContactCommand::Add {
            audience_id,
            email,
            name,
        } => client.send_json(
            Method::POST,
            &format!(
                "/api/v1/audiences/{}/contacts",
                require_path_segment(&audience_id, "audience ID")?
            ),
            &json_object(vec![
                ("email", Some(json!(email))),
                ("name", name.map(|value| json!(value))),
            ]),
        ),
        ContactCommand::Update {
            audience_id,
            contact_id,
            email,
            name,
        } => client.send_json(
            Method::PATCH,
            &format!(
                "/api/v1/audiences/{}/contacts/{}",
                require_path_segment(&audience_id, "audience ID")?,
                require_path_segment(&contact_id, "contact ID")?
            ),
            &json_object(vec![
                ("email", email.map(|value| json!(value))),
                ("name", name.map(|value| json!(value))),
            ]),
        ),
        ContactCommand::Delete {
            audience_id,
            contact_id,
        } => client.exchange(
            Method::DELETE,
            &format!(
                "/api/v1/audiences/{}/contacts/{}",
                require_path_segment(&audience_id, "audience ID")?,
                require_path_segment(&contact_id, "contact ID")?
            ),
            None,
            None,
            "application/json",
        ),
        ContactCommand::Import { audience_id, file } => client.send_text(
            Method::POST,
            &format!(
                "/api/v1/audiences/{}/contacts/import",
                require_path_segment(&audience_id, "audience ID")?
            ),
            read_bounded_text_file(&file)?,
            "text/csv",
        ),
    }
}

fn broadcast(client: &PaperBoyClient, command: BroadcastCommand) -> Result<Value> {
    match command {
        BroadcastCommand::List => client.get("/api/v1/broadcasts"),
        BroadcastCommand::Get { id } => {
            client.get(&format!("/api/v1/broadcasts/{}", require_path_segment(&id, "broadcast ID")?))
        }
        BroadcastCommand::Create(args) => client.send_once(
            "/api/v1/broadcasts",
            &json_object(vec![
                ("audience_id", Some(json!(args.audience_id))),
                ("from", Some(json!(args.from))),
                ("name", Some(json!(args.name))),
                ("template_id", Some(json!(args.template_id))),
                ("scheduled_for", args.scheduled_for.map(|value| json!(value))),
            ]),
            args.idempotency_key.as_deref(),
        ),
        BroadcastCommand::Update { id, args } => {
            let html = optional_file_or_text(args.html, args.html_file)?;
            client.send_json(
                Method::PATCH,
                &format!("/api/v1/broadcasts/{}", require_path_segment(&id, "broadcast ID")?),
                &json_object(vec![
                    ("audience_id", args.audience_id.map(|value| json!(value))),
                    ("from", args.from.map(|value| json!(value))),
                    ("html", html.map(|value| json!(value))),
                    ("name", args.name.map(|value| json!(value))),
                    ("scheduled_for", args.scheduled_for.map(|value| json!(value))),
                    ("subject", args.subject.map(|value| json!(value))),
                    ("template_id", args.template_id.map(|value| json!(value))),
                ]),
            )
        }
        BroadcastCommand::Pause { id } => client.send_json(
            Method::POST,
            &format!("/api/v1/broadcasts/{}/pause", require_path_segment(&id, "broadcast ID")?),
            &json!({}),
        ),
        BroadcastCommand::Resume { id } => client.send_json(
            Method::POST,
            &format!("/api/v1/broadcasts/{}/resume", require_path_segment(&id, "broadcast ID")?),
            &json!({}),
        ),
        BroadcastCommand::Cancel { id } => client.send_json(
            Method::POST,
            &format!("/api/v1/broadcasts/{}/cancel", require_path_segment(&id, "broadcast ID")?),
            &json!({}),
        ),
    }
}

fn suppression(client: &PaperBoyClient, command: SuppressionCommand) -> Result<Value> {
    match command {
        SuppressionCommand::List {
            after,
            limit,
            query,
            reason,
        } => {
            let mut path = "/api/v1/suppressions".to_string();
            let mut parts = Vec::new();
            if let Some(query) = query {
                parts.push(format!("query={}", encode_query(&query)));
            }
            if let Some(reason) = reason {
                parts.push(format!("reason={}", encode_query(&reason)));
            }
            if let Some(limit) = limit {
                parts.push(format!("limit={limit}"));
            }
            if let Some(after) = after {
                parts.push(format!("after={}", encode_query(&after)));
            }
            if !parts.is_empty() {
                path.push('?');
                path.push_str(&parts.join("&"));
            }
            client.get(&path)
        }
        SuppressionCommand::Get { id } => client.get(&format!(
            "/api/v1/suppressions/{}",
            require_path_segment(&id, "suppression ID")?
        )),
        SuppressionCommand::Create { email, reason } => client.send_json(
            Method::POST,
            "/api/v1/suppressions",
            &json!({ "email": email, "reason": reason }),
        ),
        SuppressionCommand::Update { id, email, reason } => client.send_json(
            Method::PATCH,
            &format!("/api/v1/suppressions/{}", require_path_segment(&id, "suppression ID")?),
            &json_object(vec![
                ("email", email.map(|value| json!(value))),
                ("reason", reason.map(|value| json!(value))),
            ]),
        ),
        SuppressionCommand::Delete { id } => client.exchange(
            Method::DELETE,
            &format!("/api/v1/suppressions/{}", require_path_segment(&id, "suppression ID")?),
            None,
            None,
            "application/json",
        ),
        SuppressionCommand::Import { file } => client.send_text(
            Method::POST,
            "/api/v1/suppressions/import",
            read_bounded_text_file(&file)?,
            "text/csv",
        ),
    }
}

fn webhook(client: &PaperBoyClient, command: WebhookCommand) -> Result<Value> {
    match command {
        WebhookCommand::Get => client.get("/api/v1/webhooks"),
        WebhookCommand::Configure { url } => {
            client.send_json(Method::PUT, "/api/v1/webhooks", &json!({ "url": url }))
        }
    }
}

fn provider(client: &PaperBoyClient, command: ProviderCommand) -> Result<Value> {
    match command {
        ProviderCommand::Get => client.get("/api/v1/providers"),
        ProviderCommand::Update { body } => {
            client.send_json(Method::PATCH, "/api/v1/providers", &parse_json(&body, "--body")?)
        }
        ProviderCommand::Test { provider } => client.send_json(
            Method::POST,
            "/api/v1/providers/test",
            &json!({ "provider": provider }),
        ),
    }
}

fn rate_limits(client: &PaperBoyClient, command: RateLimitCommand) -> Result<Value> {
    match command {
        RateLimitCommand::Get => client.get("/api/v1/rate-limits"),
        RateLimitCommand::Update { live, test } => client.send_json(
            Method::PATCH,
            "/api/v1/rate-limits",
            &json_object(vec![
                ("live_limit_per_minute", optional_limit(live)?),
                ("test_limit_per_minute", optional_limit(test)?),
            ]),
        ),
    }
}

fn open_tracking(client: &PaperBoyClient, command: OpenTrackingCommand) -> Result<Value> {
    match command {
        OpenTrackingCommand::Get => client.get("/api/v1/open-tracking"),
        OpenTrackingCommand::Update { enabled } => client.send_json(
            Method::PATCH,
            "/api/v1/open-tracking",
            &json!({ "enabled": enabled }),
        ),
    }
}

fn api(client: &PaperBoyClient, args: ApiArgs) -> Result<Value> {
    if args.method.bytes().any(|byte| byte < 0x20 || byte == 0x7f) {
        anyhow::bail!("HTTP method must not contain control characters");
    }
    let normalized_method = args.method.trim().to_ascii_uppercase();
    if normalized_method.is_empty() {
        anyhow::bail!("HTTP method must not be empty");
    }
    let method = normalized_method
        .parse::<Method>()
        .with_context(|| format!("Unsupported HTTP method {}", args.method))?;
    let body = match (args.body, args.body_file) {
        (Some(body), None) => Some(body),
        (None, Some(path)) => Some(read_bounded_text_file(&path)?),
        (None, None) => None,
        (Some(_), Some(_)) => anyhow::bail!("Use either --body or --body-file"),
    };
    client.exchange(
        method,
        &args.path,
        body,
        args.idempotency_key.as_deref(),
        &args.content_type,
    )
}

fn read_bounded_text_file(path: &Path) -> Result<String> {
    let file = File::open(path).with_context(|| format!("Could not read {}", path.display()))?;
    let metadata = file
        .metadata()
        .with_context(|| format!("Could not inspect {}", path.display()))?;
    if metadata.is_dir() {
        anyhow::bail!("{} is a directory", path.display());
    }
    if metadata.is_file() && metadata.len() > MAX_REQUEST_FILE_BYTES {
        anyhow::bail!(
            "{} exceeds the {MAX_REQUEST_FILE_BYTES}-byte request file limit",
            path.display()
        );
    }
    let mut bytes = Vec::new();
    file.take(MAX_REQUEST_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .with_context(|| format!("Could not read {}", path.display()))?;
    if bytes.len() as u64 > MAX_REQUEST_FILE_BYTES {
        anyhow::bail!(
            "{} exceeds the {MAX_REQUEST_FILE_BYTES}-byte request file limit",
            path.display()
        );
    }
    String::from_utf8(bytes)
        .with_context(|| format!("{} must contain valid UTF-8 text", path.display()))
}

fn optional_file_or_text(
    text: Option<String>,
    file: Option<PathBuf>,
) -> Result<Option<String>> {
    match (text, file) {
        (Some(text), None) => Ok(Some(text)),
        (None, Some(path)) => Ok(Some(read_bounded_text_file(&path)?)),
        (None, None) => Ok(None),
        (Some(_), Some(_)) => anyhow::bail!("Use either an inline HTML flag or --html-file"),
    }
}

fn optional_json(value: Option<String>) -> Result<Option<Value>> {
    value.map(|value| parse_json(&value, "--data")).transpose()
}

fn optional_limit(value: Option<String>) -> Result<Option<Value>> {
    match value.as_deref() {
        None => Ok(None),
        Some("null") => Ok(Some(Value::Null)),
        Some(raw) => Ok(Some(json!(raw
            .parse::<u32>()
            .context("Rate-limit overrides must be a whole number or null")?))),
    }
}

fn parse_json(value: &str, flag: &str) -> Result<Value> {
    serde_json::from_str(value).with_context(|| format!("{flag} must be valid JSON"))
}

fn read_json_file(path: &Path) -> Result<Value> {
    parse_json(&read_bounded_text_file(path)?, "file")
}

fn require_path_segment(value: &str, name: &str) -> Result<String> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
    {
        anyhow::bail!("{name} must be non-empty without dot segments or control characters");
    }
    Ok(encode_path_segment(value))
}

fn encode_path_segment(value: &str) -> String {
    match value {
        "." => "%2E".to_string(),
        ".." => "%2E%2E".to_string(),
        _ => encode_query(value),
    }
}

fn encode_query(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

fn print_json(value: &Value) -> Result<()> {
    writeln!(io::stdout(), "{}", serde_json::to_string_pretty(value)?)?;
    Ok(())
}
