package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func mustParse(t *testing.T, args []string) (Config, *Invocation) {
	t.Helper()
	os.Setenv("PAPERBOY_API_KEY", "test-key")
	defer os.Unsetenv("PAPERBOY_API_KEY")
	cfg, inv, err := ParseArgs(args)
	if err != nil {
		t.Fatalf("ParseArgs(%v): %v", args, err)
	}
	return cfg, inv
}

func TestParseBasics(t *testing.T) {
	cfg, inv := mustParse(t, []string{"templates", "get", "abc-123"})
	if inv.Resource.Name != "templates" || inv.Action.Name != "get" {
		t.Fatalf("wrong lookup: %+v", inv.Action)
	}
	if cfg.Endpoint != "http://localhost:3000" {
		t.Fatalf("default endpoint: %s", cfg.Endpoint)
	}

	cfg, _ = mustParse(t, []string{"-e", "https://api.example.com/", "-k", "k", "templates", "list"})
	if cfg.Endpoint != "https://api.example.com/" || cfg.APIKey != "k" {
		t.Fatalf("flags: %+v", cfg)
	}

	if _, _, err := ParseArgs([]string{"nope", "list"}); err == nil {
		t.Fatal("expected unknown resource error")
	}
	os.Setenv("PAPERBOY_API_KEY", "test-key")
	defer os.Unsetenv("PAPERBOY_API_KEY")
	if _, _, err := ParseArgs([]string{"templates", "get"}); err == nil {
		t.Fatal("expected missing positional error")
	}
	if _, _, err := ParseArgs([]string{"templates", "list", "--set", "a=b"}); err == nil {
		t.Fatal("expected --set rejection on bodyless action")
	}
}

func TestCompactFlagPositions(t *testing.T) {
	for _, args := range [][]string{
		{"--compact", "templates", "get", "template-id"},
		{"templates", "--compact", "get", "template-id"},
		{"templates", "get", "--compact", "template-id"},
		{"templates", "get", "template-id", "--compact"},
	} {
		cfg, inv := mustParse(t, args)
		if !cfg.Compact || inv.Resource.Name != "templates" || inv.Action.Name != "get" ||
			len(inv.Position) != 1 || inv.Position[0] != "template-id" {
			t.Fatalf("wrong invocation for %v: %+v / %+v", args, cfg, inv)
		}
	}
}

func TestRequestURL(t *testing.T) {
	_, inv := mustParse(t, []string{"contacts", "get", "reader@example.net"})
	u, err := inv.RequestURL("http://localhost:3000/")
	if err != nil {
		t.Fatal(err)
	}
	if u != "http://localhost:3000/api/v1/contacts/reader@example.net" {
		t.Fatalf("url: %s", u)
	}

	_, inv = mustParse(t, []string{
		"broadcasts", "recipients", "b123",
		"--query", "type=opened", "--query", "limit=10",
	})
	u, err = inv.RequestURL("http://localhost:3000")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(u, "http://localhost:3000/api/v1/broadcasts/b123/recipients?") ||
		!strings.Contains(u, "type=opened") || !strings.Contains(u, "limit=10") {
		t.Fatalf("url: %s", u)
	}

	// Repeated --query keys preserve all values rather than silently overwriting.
	_, inv = mustParse(t, []string{
		"emails", "metrics",
		"--query", "metrics=sent", "--query", "metrics=bounced",
	})
	u, err = inv.RequestURL("http://localhost:3000")
	if err != nil {
		t.Fatal(err)
	}
	if u != "http://localhost:3000/api/v1/emails/metrics?metrics=sent&metrics=bounced" {
		t.Fatalf("repeated query url: %s", u)
	}
}

func TestBuildBody(t *testing.T) {
	_, inv := mustParse(t, []string{
		"templates", "create",
		"--set", "name=Welcome",
		"--set", "required_variables=[\"a\"]",
		"--json", `{"subject": "Hi"}`,
	})
	raw, ct, err := inv.BuildBody()
	if err != nil {
		t.Fatal(err)
	}
	if ct != "application/json" {
		t.Fatalf("content type: %s", ct)
	}
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatal(err)
	}
	if body["name"] != "Welcome" || body["subject"] != "Hi" {
		t.Fatalf("body: %v", body)
	}
	if vars, ok := body["required_variables"].([]any); !ok || vars[0] != "a" {
		t.Fatalf("coercion: %v", body)
	}

	// --body-file wins as the base document.
	dir := t.TempDir()
	file := filepath.Join(dir, "batch.json")
	if err := os.WriteFile(file, []byte(`[{"to":"a@x.com"}]`), 0o600); err != nil {
		t.Fatal(err)
	}
	_, inv = mustParse(t, []string{"emails", "send-batch", "--body-file", file})
	raw, _, err = inv.BuildBody()
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(raw)) != `[{"to":"a@x.com"}]` {
		t.Fatalf("body file: %s", raw)
	}
}

func TestRoundTrip(t *testing.T) {
	var gotMethod, gotPath, gotAuth, gotCT string
	var gotBody []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod, gotPath = r.Method, r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotCT = r.Header.Get("Content-Type")
		gotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"123"}`))
	}))
	defer server.Close()

	cfg, inv := mustParse(t, []string{
		"-e", server.URL, "templates", "create",
		"--set", "name=Welcome", "--set", "subject=Hi",
	})
	payload, status, err := inv.Do(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if status != http.StatusCreated {
		t.Fatalf("status: %d", status)
	}
	if gotMethod != "POST" || gotPath != "/api/v1/templates" {
		t.Fatalf("request: %s %s", gotMethod, gotPath)
	}
	if gotAuth != "Bearer test-key" || gotCT != "application/json" {
		t.Fatalf("headers: %q %q", gotAuth, gotCT)
	}
	var body map[string]any
	if err := json.Unmarshal(gotBody, &body); err != nil {
		t.Fatal(err)
	}
	if body["name"] != "Welcome" {
		t.Fatalf("body: %v", body)
	}
	var out bytes.Buffer
	if err := PrintJSON(&out, payload, false); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"id": "123"`) {
		t.Fatalf("output: %s", out.String())
	}
}

func TestHTTPError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"error":{"code":"validation_error"}}`))
	}))
	defer server.Close()

	cfg, inv := mustParse(t, []string{"-e", server.URL, "templates", "list"})
	_, status, err := inv.Do(cfg)
	herr, ok := err.(*httpError)
	if !ok || status != 422 || herr.Status != 422 {
		t.Fatalf("err: %v status %d", err, status)
	}
}

func TestResponseSizeLimit(t *testing.T) {
	t.Setenv("PAPERBOY_API_KEY", "test-key")
	const limit = 20 << 20
	for _, size := range []int{limit - 1, limit, limit + 1, 23 << 20} {
		// A valid JSON response, including at the exact supported boundary.
		payload := []byte(`{"body":"` + strings.Repeat("x", size-12) + `"}` + "\n")
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(payload)
		}))
		var out, stderr bytes.Buffer
		err := run([]string{"-e", server.URL, "templates", "list", "--compact"}, &out, &stderr)
		server.Close()
		if size > limit {
			if err == nil || !strings.Contains(err.Error(), "response exceeds") {
				t.Errorf("size %d: expected explicit size error, got %v", size, err)
			}
			if out.Len() != 0 {
				t.Errorf("size %d: printed %d truncated bytes", size, out.Len())
			}
		} else if err != nil || !bytes.Equal(out.Bytes(), payload) || !json.Valid(out.Bytes()) {
			t.Errorf("size %d: response changed or failed: %v", size, err)
		}
	}
}

func TestMultipartUpload(t *testing.T) {
	var gotCT string
	var gotFile []byte
	fields := map[string]string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotCT = r.Header.Get("Content-Type")
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Errorf("parse: %v", err)
		}
		for k, v := range r.MultipartForm.Value {
			fields[k] = v[0]
		}
		f, _, err := r.FormFile("file")
		if err != nil {
			t.Errorf("form file: %v", err)
		} else {
			gotFile, _ = io.ReadAll(f)
			f.Close()
		}
		_, _ = w.Write([]byte(`{"status":"completed"}`))
	}))
	defer server.Close()

	dir := t.TempDir()
	csv := filepath.Join(dir, "contacts.csv")
	if err := os.WriteFile(csv, []byte("email\na@x.com\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, inv := mustParse(t, []string{
		"-e", server.URL, "contacts", "import",
		"--file", csv, "--set", "on_conflict=upsert",
	})
	if _, _, err := inv.Do(cfg); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(gotCT, "multipart/form-data") {
		t.Fatalf("content type: %s", gotCT)
	}
	if string(gotFile) != "email\na@x.com\n" || fields["on_conflict"] != "upsert" {
		t.Fatalf("upload: %q %v", gotFile, fields)
	}
}

func TestRunHelpAndVersion(t *testing.T) {
	var out bytes.Buffer
	if err := run([]string{"version"}, &out, &out); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(out.String(), "paperboy ") {
		t.Fatalf("version: %s", out.String())
	}
	out.Reset()
	if err := run([]string{"templates", "help"}, &out, &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "paperboy templates create") {
		t.Fatalf("help: %s", out.String())
	}
}

func TestAttachmentDownloadPreservesBytes(t *testing.T) {
	t.Setenv("PAPERBOY_API_KEY", "test-key")
	for _, payload := range [][]byte{
		{0x20, 0x09, 0x00, 0x01, 0xff, 0x0d, 0x0a},
		[]byte("  {\"number\":9007199254740993} \r\n"),
		[]byte(" \t text \r\n"),
		{},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/attachments/download" || r.URL.Query().Get("token") != "signed-token" {
				t.Errorf("unexpected download URL: %s", r.URL)
			}
			_, _ = w.Write(payload)
		}))
		for _, compact := range []bool{false, true} {
			args := []string{"-e", server.URL, "attachments", "download", "--query", "token=signed-token"}
			if compact {
				args = append(args, "--compact")
			}
			var out, stderr bytes.Buffer
			if err := run(args, &out, &stderr); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(out.Bytes(), payload) {
				t.Errorf("compact=%t: got %x, want %x", compact, out.Bytes(), payload)
			}
		}
		server.Close()
	}
}

func TestParseAndBodyHardening(t *testing.T) {
	t.Setenv("PAPERBOY_API_KEY", "test-key")

	// Values starting with '-' are accepted by value-taking flags.
	_, inv := mustParse(t, []string{
		"templates", "create",
		"--set", "subject=-5% off today",
		"--set", "name=Promo",
	})
	if inv.Sets["subject"] != "-5% off today" {
		t.Fatalf("negative-prefix value dropped: %+v", inv.Sets)
	}

	// A second value would replace the first, and its recipient would get nothing.
	_, _, err := ParseArgs([]string{"emails", "send", "--set", "to=ann@example.net", "--set", "to=bob@example.net"})
	if err == nil || !strings.Contains(err.Error(), "--set to was given twice") {
		t.Fatalf("repeated --set: got %v", err)
	}

	// Missing value at end of args produces an explicit usage error.
	if _, _, err := ParseArgs([]string{"templates", "list", "--endpoint"}); err == nil {
		t.Fatal("expected error for trailing --endpoint without value")
	}

	// Combining --json and --body-file is rejected explicitly.
	if _, _, err := ParseArgs([]string{
		"templates", "create",
		"--json", `{"name":"A"}`,
		"--body-file", "body.json",
	}); err == nil {
		t.Fatal("expected error when combining --json and --body-file")
	}

	// Top-level JSON arrays work with --json for batch send.
	_, inv = mustParse(t, []string{
		"emails", "send-batch",
		"--json", `[{"to":"a@example.net"}]`,
	})
	raw, ct, err := inv.BuildBody()
	if err != nil || ct != "application/json" || string(raw) != `[{"to":"a@example.net"}]` {
		t.Fatalf("array --json failed: raw=%q ct=%q err=%v", raw, ct, err)
	}

	// Explicit empty JSON object --json '{}' is preserved instead of dropped.
	_, inv = mustParse(t, []string{"templates", "create", "--json", "{}"})
	raw, ct, err = inv.BuildBody()
	if err != nil || ct != "application/json" || string(raw) != "{}" {
		t.Fatalf("empty object --json failed: raw=%q ct=%q err=%v", raw, ct, err)
	}

	// Upload actions require --file.
	if _, _, err := ParseArgs([]string{"contacts", "import"}); err == nil {
		t.Fatal("expected error when --file is omitted on upload action")
	}

	// Invalid endpoint scheme or credentials are rejected.
	if _, _, err := ParseArgs([]string{"-e", "ftp://example.com", "templates", "list"}); err == nil {
		t.Fatal("expected error for non-http endpoint")
	}
	if _, _, err := ParseArgs([]string{"-e", "https://user:pass@example.com", "templates", "list"}); err == nil {
		t.Fatal("expected error for endpoint with userinfo")
	}
	if _, _, err := ParseArgs([]string{"-e", "https://:443", "templates", "list"}); err == nil {
		t.Fatal("expected error for endpoint with empty hostname")
	}
	if _, _, err := ParseArgs([]string{"-e", " https://example.com", "templates", "list"}); err == nil {
		t.Fatal("expected error for padded endpoint")
	}
	if _, _, err := ParseArgs([]string{"-e", "https://example.com\r\n", "templates", "list"}); err == nil {
		t.Fatal("expected error for endpoint with control characters")
	}

	// Explicit --compact boolean values are parsed and validated.
	cfgFalse, _ := mustParse(t, []string{"--compact=false", "templates", "list"})
	if cfgFalse.Compact {
		t.Fatal("expected --compact=false to leave Compact=false")
	}
	cfgTrue, _ := mustParse(t, []string{"--compact=true", "templates", "list"})
	if !cfgTrue.Compact {
		t.Fatal("expected --compact=true to set Compact=true")
	}
	if _, _, err := ParseArgs([]string{"--compact=maybe", "templates", "list"}); err == nil {
		t.Fatal("expected error for invalid --compact boolean value")
	}

	// Huge --timeout values are bounded to prevent time.Duration overflow.
	if _, _, err := ParseArgs([]string{"--timeout", "999999999999", "templates", "list"}); err == nil {
		t.Fatal("expected error for excessive --timeout")
	}

	// API keys with C0/DEL control characters are rejected.
	if _, _, err := ParseArgs([]string{"-k", "pb_test_\x07bell", "templates", "list"}); err == nil {
		t.Fatal("expected error for control character in API key")
	}

	// JSON null bodies are rejected explicitly instead of silently sending an empty body.
	_, inv = mustParse(t, []string{"templates", "create", "--json", "null"})
	if _, _, err := inv.BuildBody(); err == nil {
		t.Fatal("expected error for --json null")
	}

	// Help words after -- or as flag values do not hijack command execution.
	var gotPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"help"}`))
	}))
	defer server.Close()
	var out, stderr bytes.Buffer
	if err := run([]string{"-e", server.URL, "-k", "test-key", "contacts", "get", "--", "help"}, &out, &stderr); err != nil {
		t.Fatalf("unexpected error for literal positional help after --: %v", err)
	}
	if gotPath != "/api/v1/contacts/help" {
		t.Fatalf("expected request to /api/v1/contacts/help, got %q (stdout=%q)", gotPath, out.String())
	}

	// Flag value matching a resource name does not confuse printHelp.
	out.Reset()
	if err := run([]string{"-k", "templates", "--help"}, &out, &stderr); err != nil {
		t.Fatalf("help failed: %v", err)
	}
	if !strings.Contains(out.String(), "Resources:") {
		t.Fatalf("expected root help when 'templates' was the -k value, got: %s", out.String())
	}

	// Empty, dot-segment, or control-char positional path arguments are rejected in RequestURL.
	for _, bad := range []string{"", ".", "..", "id\x07x"} {
		_, inv = mustParse(t, []string{"templates", "get", bad})
		if _, err := inv.RequestURL("http://localhost:3000"); err == nil {
			t.Fatalf("expected error for path argument %q", bad)
		}
	}
}

func TestCheckRedirectAndFileBounds(t *testing.T) {
	// 2-hop redirect to a subdomain must strip Authorization against initial via[0], not prev.
	initial, _ := http.NewRequest("GET", "https://example.com/api/v1/templates", nil)
	hop1, _ := http.NewRequest("GET", "https://sub.example.com/step1", nil)
	hop2, _ := http.NewRequest("GET", "https://sub.example.com/step2", nil)
	hop2.Header.Set("Authorization", "Bearer test-key")
	if err := checkRedirect(hop2, []*http.Request{initial, hop1}); err != nil {
		t.Fatalf("unexpected error on HTTPS same-subdomain hop: %v", err)
	}
	if got := hop2.Header.Get("Authorization"); got != "" {
		t.Fatalf("expected Authorization stripped on 2-hop subdomain redirect, got %q", got)
	}

	// A -> B -> A redirect chain must not re-attach Authorization after bouncing through another host.
	returnHome, _ := http.NewRequest("GET", "https://example.com/api/v1/templates", nil)
	returnHome.Header.Set("Authorization", "Bearer test-key")
	if err := checkRedirect(returnHome, []*http.Request{initial, hop1}); err != nil {
		t.Fatalf("unexpected error on A->B->A redirect: %v", err)
	}
	if got := returnHome.Header.Get("Authorization"); got != "" {
		t.Fatalf("expected Authorization stripped on A->B->A redirect, got %q", got)
	}

	// Redirect without hostname is refused.
	noHost, _ := http.NewRequest("GET", "https://:443/api/v1/templates", nil)
	if err := checkRedirect(noHost, []*http.Request{initial}); err == nil {
		t.Fatal("expected redirect without hostname to be refused")
	}

	// Downgrade from HTTPS to HTTP is refused even after intermediate hops.
	downgrade, _ := http.NewRequest("GET", "http://example.com/api/v1/templates", nil)
	if err := checkRedirect(downgrade, []*http.Request{initial}); err == nil {
		t.Fatal("expected HTTPS->HTTP redirect to be refused")
	}

	// Non-HTTP(S) redirect schemes are refused.
	nonHTTP, _ := http.NewRequest("GET", "file:///etc/passwd", nil)
	if err := checkRedirect(nonHTTP, []*http.Request{initial}); err == nil {
		t.Fatal("expected non-HTTP(S) redirect to be refused")
	}

	// Redirects carrying embedded credentials are refused.
	withCreds, _ := http.NewRequest("GET", "https://user:secret@example.com/api/v1/templates", nil)
	if err := checkRedirect(withCreds, []*http.Request{initial}); err == nil {
		t.Fatal("expected redirect with embedded credentials to be refused")
	}

	// readBoundedFile rejects directories and files exceeding the cap.
	dir := t.TempDir()
	if _, err := readBoundedFile(dir, 1024); err == nil {
		t.Fatal("expected readBoundedFile to reject directory")
	}
	big := filepath.Join(dir, "big.json")
	if err := os.WriteFile(big, bytes.Repeat([]byte("a"), 128), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readBoundedFile(big, 64); err == nil {
		t.Fatal("expected readBoundedFile to reject oversized file")
	}

	// PrintJSON must not mutate caller's payload backing array.
	original := []byte(`{"id":"1"}   `)
	snapshot := append([]byte(nil), original...)
	var out bytes.Buffer
	if err := PrintJSON(&out, original, true); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(original, snapshot) {
		t.Fatalf("PrintJSON mutated payload backing array: got %q want %q", original, snapshot)
	}
	if out.String() != "{\"id\":\"1\"}\n" {
		t.Fatalf("unexpected compact PrintJSON output: %q", out.String())
	}

	// Pretty PrintJSON preserves large 64-bit integer precision without float64 rounding.
	out.Reset()
	if err := PrintJSON(&out, []byte(`{"big":9007199254740993,"first":1}`), false); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"big": 9007199254740993`) {
		t.Fatalf("pretty PrintJSON corrupted 64-bit integer: %s", out.String())
	}

	// Explicit --help=<bool> and --version=<bool> validate boolean values.
	if _, _, err := ParseArgs([]string{"--help=maybe", "templates", "list"}); err == nil {
		t.Fatal("expected error for invalid --help boolean value")
	}
	if _, _, err := ParseArgs([]string{"--version=maybe", "templates", "list"}); err == nil {
		t.Fatal("expected error for invalid --version boolean value")
	}
	_, invNoHelp := mustParse(t, []string{"--help=false", "--version=false", "templates", "list"})
	if invNoHelp.Resource == nil || invNoHelp.Resource.Name != "templates" {
		t.Fatalf("expected --help=false --version=false to proceed to templates list, got %+v", invNoHelp)
	}

	// sanitizeMultipartFilename strips control chars and falls back on empty/dot segments.
	if got := sanitizeMultipartFilename("bad\r\nname.csv"); got != "badname.csv" {
		t.Fatalf("unexpected sanitized filename: %q", got)
	}
	if got := sanitizeMultipartFilename("\r\n"); got != "upload" {
		t.Fatalf("expected upload fallback, got %q", got)
	}
	if got := sanitizeMultipartFilename("   \t  "); got != "upload" {
		t.Fatalf("expected upload fallback for whitespace-only filename, got %q", got)
	}

	// Empty-string --json, --body-file, and --file flags are rejected explicitly rather than ignored.
	for _, args := range [][]string{
		{"templates", "list", "--json", ""},
		{"templates", "list", "--body-file", ""},
		{"templates", "list", "--file", ""},
		{"templates", "create", "--json", ""},
		{"templates", "create", "--json", "   "},
		{"templates", "create", "--body-file", ""},
		{"templates", "create", "--json", "{}", "--body-file", ""},
		{"-e", "", "templates", "list"},
		{"--endpoint=", "templates", "list"},
		{"-k", "", "templates", "list"},
		{"--api-key=", "templates", "list"},
		{"-k", "pb_test with space", "templates", "list"},
		{"-k", "pb_test_café", "templates", "list"},
		{"-k", "test-key", "suppressions", "import", "--file", "list.csv", "--set", "ignored=true"},
		{"-k", "test-key", "audiences", "import", "aud-1", "--file", "list.csv", "--set", "ignored=true"},
	} {
		if _, _, err := ParseArgs(args); err == nil {
			t.Fatalf("expected usage error for %v", args)
		}
	}
	// Multipart form uploads still accept --set fields.
	_, invForm := mustParse(t, []string{"contacts", "import", "--file", "list.csv", "--set", "audience_id=aud-1"})
	if len(invForm.Sets) != 1 {
		t.Fatalf("expected contacts import to accept --set, got inv=%+v", invForm)
	}
}

func TestIdempotencyKey(t *testing.T) {
	t.Setenv("PAPERBOY_API_KEY", "test-key")
	got := ""
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Get("Idempotency-Key")
		_, _ = w.Write([]byte("{}"))
	}))
	defer server.Close()
	cfg, inv := mustParse(t, []string{"-e", server.URL, "broadcasts", "create", "--set", "name=News", "--idempotency-key", "news-42"})
	if _, _, err := inv.Do(cfg); err != nil || got != "news-42" {
		t.Fatalf("sent %q, %v", got, err)
	}
	for _, args := range [][]string{
		{"templates", "create", "--idempotency-key", "news-42"},
		{"broadcasts", "create", "--idempotency-key", ""},
		{"broadcasts", "create", "--idempotency-key", "two words"},
		{"broadcasts", "create", "--idempotency-key", strings.Repeat("k", 257)},
	} {
		if _, _, err := ParseArgs(args); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
}
