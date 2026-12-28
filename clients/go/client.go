package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Config holds global connection options.
type Config struct {
	Endpoint string
	APIKey   string
	Timeout  time.Duration
	Compact  bool
}

// Invocation holds the parsed command line for one action.
type Invocation struct {
	Resource    *Resource
	Action      *Action
	Position    []string
	Sets        map[string]string
	Queries     map[string]string
	queryValues url.Values
	JSONBody    string
	BodyFile    string
	File        string
	RetryKey    string
	hasRetryKey bool
	hasJSON     bool
	hasBodyFile bool
	hasFile     bool
}

type usageError struct{ msg string }

func (e *usageError) Error() string { return e.msg }

type httpError struct {
	Status int
	Body   []byte
}

func (e *httpError) Error() string { return "status " + strconv.Itoa(e.Status) }

const maxTimeoutSeconds = 86400
const maxRequestFileBytes = 25 << 20

func readBoundedFile(path string, maxBytes int64) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		return nil, fmt.Errorf("path is a directory")
	}
	if info.Mode().IsRegular() && info.Size() > maxBytes {
		return nil, fmt.Errorf("file exceeds %d-byte limit", maxBytes)
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("file exceeds %d-byte limit", maxBytes)
	}
	return data, nil
}

func hasControlChars(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] == 0x7f {
			return true
		}
	}
	return false
}

func isVisibleASCII(value string) bool {
	if len(value) == 0 {
		return false
	}
	for i := 0; i < len(value); i++ {
		if value[i] < 0x21 || value[i] > 0x7e {
			return false
		}
	}
	return true
}

func sanitizeMultipartFilename(name string) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, name)
	if strings.TrimSpace(cleaned) == "" || cleaned == "." || cleaned == ".." {
		return "upload"
	}
	return cleaned
}

// ParseArgs parses global flags plus resource/action/inputs.
// Flags may appear in any order: the first two non-flag arguments are the
// resource and action, remaining non-flag arguments fill positional slots.
func ParseArgs(args []string) (Config, *Invocation, error) {
	cfg := Config{Timeout: 30 * time.Second}
	inv := &Invocation{
		Sets:        map[string]string{},
		Queries:     map[string]string{},
		queryValues: url.Values{},
	}
	var position []string
	helpRequested := false
	hasEndpoint := false
	hasAPIKey := false

	i := 0
	endOfFlags := false
	for i < len(args) {
		arg := args[i]
		if !endOfFlags && arg == "--" {
			endOfFlags = true
			i++
			continue
		}
		var key, value string
		isFlag := false
		hasExplicitValue := false
		if !endOfFlags && strings.HasPrefix(arg, "--") {
			isFlag = true
			key = arg[2:]
			if idx := strings.IndexByte(key, '='); idx >= 0 {
				value = key[idx+1:]
				key = key[:idx]
				hasExplicitValue = true
			}
			if !hasExplicitValue && key != "compact" && key != "help" && key != "version" {
				if i+1 >= len(args) {
					return cfg, nil, &usageError{msg: "flag --" + key + " requires a value"}
				}
				i++
				value = args[i]
			}
		} else if !endOfFlags && (arg == "-e" || arg == "-k" || arg == "-h" || arg == "-V") {
			isFlag = true
			key = arg[1:]
			if key != "h" && key != "V" {
				if i+1 >= len(args) {
					return cfg, nil, &usageError{msg: "flag -" + key + " requires a value"}
				}
				i++
				value = args[i]
			}
		}
		if !isFlag {
			if !endOfFlags && arg == "help" && len(position) <= 1 {
				helpRequested = true
			}
			position = append(position, arg)
			i++
			continue
		}

		switch key {
		case "e", "endpoint":
			cfg.Endpoint = value
			hasEndpoint = true
		case "k", "api-key":
			cfg.APIKey = value
			hasAPIKey = true
		case "timeout":
			seconds, err := strconv.Atoi(value)
			if err != nil || seconds <= 0 || seconds > maxTimeoutSeconds {
				return cfg, nil, &usageError{msg: fmt.Sprintf("--timeout needs a whole number of seconds between 1 and %d", maxTimeoutSeconds)}
			}
			cfg.Timeout = time.Duration(seconds) * time.Second
		case "compact":
			if !hasExplicitValue {
				cfg.Compact = true
			} else {
				parsedBool, err := strconv.ParseBool(value)
				if err != nil {
					return cfg, nil, &usageError{msg: "--compact requires true or false when given a value"}
				}
				cfg.Compact = parsedBool
			}
		case "set":
			k, v, ok := strings.Cut(value, "=")
			if !ok || k == "" {
				return cfg, nil, &usageError{msg: "--set needs key=value"}
			}
			if _, given := inv.Sets[k]; given {
				return cfg, nil, &usageError{msg: fmt.Sprintf(`--set %s was given twice. For several values, use one --set %s='["first","second"]'`, k, k)}
			}
			inv.Sets[k] = v
		case "query":
			k, v, ok := strings.Cut(value, "=")
			if !ok || k == "" {
				return cfg, nil, &usageError{msg: "--query needs key=value"}
			}
			inv.Queries[k] = v
			inv.queryValues.Add(k, v)
		case "idempotency-key":
			inv.RetryKey = value
			inv.hasRetryKey = true
		case "json":
			inv.JSONBody = value
			inv.hasJSON = true
		case "body-file":
			inv.BodyFile = value
			inv.hasBodyFile = true
		case "file":
			inv.File = value
			inv.hasFile = true
		case "V", "version":
			if !hasExplicitValue {
				return cfg, &Invocation{}, nil
			}
			parsedBool, err := strconv.ParseBool(value)
			if err != nil {
				return cfg, nil, &usageError{msg: "--version requires true or false when given a value"}
			}
			if parsedBool {
				return cfg, &Invocation{}, nil
			}
		case "h", "help":
			if !hasExplicitValue {
				return cfg, nil, &usageError{msg: "help requested"}
			}
			parsedBool, err := strconv.ParseBool(value)
			if err != nil {
				return cfg, nil, &usageError{msg: "--help requires true or false when given a value"}
			}
			if parsedBool {
				return cfg, nil, &usageError{msg: "help requested"}
			}
		default:
			return cfg, nil, &usageError{msg: "unknown flag --" + key}
		}
		i++
	}

	if helpRequested {
		return cfg, nil, &usageError{msg: "help requested"}
	}

	if !hasEndpoint && cfg.Endpoint == "" {
		cfg.Endpoint = os.Getenv("PAPERBOY_URL")
	}
	if !hasEndpoint && cfg.Endpoint == "" {
		cfg.Endpoint = "http://localhost:3000"
	}
	if !hasAPIKey && cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("PAPERBOY_API_KEY")
	}

	if len(position) == 0 {
		return cfg, nil, &usageError{msg: "a resource is required"}
	}
	if position[0] == "help" {
		return cfg, nil, &usageError{msg: "help requested"}
	}
	if len(position) == 1 && (position[0] == "version" || position[0] == "--version" || position[0] == "-V") {
		return cfg, &Invocation{}, nil
	}
	if len(position) < 2 {
		return cfg, nil, &usageError{msg: "an action is required"}
	}

	resource, action, err := Lookup(position[0], position[1])
	if err != nil {
		return cfg, nil, err
	}
	inv.Resource, inv.Action = resource, action
	inv.Position = position[2:]

	if len(inv.Position) < len(action.Slots) {
		return cfg, nil, &usageError{msg: fmt.Sprintf(
			"action %s %s needs %d argument(s): %s",
			resource.Name, action.Name, len(action.Slots), strings.Join(action.Slots, ", "))}
	}
	if hasAPIKey && cfg.APIKey == "" {
		return cfg, nil, &usageError{msg: "--api-key requires a non-empty API key"}
	}
	if cfg.APIKey == "" {
		return cfg, nil, fmt.Errorf("set PAPERBOY_API_KEY or pass --api-key")
	}
	if !isVisibleASCII(cfg.APIKey) {
		return cfg, nil, &usageError{msg: "API key must contain only visible ASCII characters without whitespace or control characters"}
	}
	if hasEndpoint && cfg.Endpoint == "" {
		return cfg, nil, &usageError{msg: "--endpoint requires a non-empty http(s) URL"}
	}
	if err := validateEndpoint(cfg.Endpoint); err != nil {
		return cfg, nil, err
	}
	if err := inv.validate(); err != nil {
		return cfg, nil, err
	}
	return cfg, inv, nil
}

func validateEndpoint(raw string) error {
	if strings.TrimSpace(raw) != raw || hasControlChars(raw) {
		return &usageError{msg: "endpoint must not contain leading/trailing whitespace or control characters"}
	}
	parsed, err := url.Parse(raw)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.Hostname() == "" {
		return &usageError{msg: "endpoint must be an absolute http(s) URL"}
	}
	if parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return &usageError{msg: "endpoint must not include credentials, query, or fragment"}
	}
	return nil
}

func (inv *Invocation) validate() error {
	if len(inv.Position) > len(inv.Action.Slots) {
		return &usageError{msg: fmt.Sprintf(
			"too many arguments for %s %s",
			inv.Resource.Name, inv.Action.Name)}
	}
	if len(inv.Sets) > 0 && !inv.Action.HasBody && !strings.HasPrefix(inv.Action.Upload, "form:") {
		return &usageError{msg: "action does not accept --set"}
	}
	if len(inv.Queries) > 0 && !inv.Action.HasQuery {
		return &usageError{msg: "action does not accept --query"}
	}
	if inv.hasRetryKey && !inv.Action.Retryable {
		return &usageError{msg: "action does not accept --idempotency-key"}
	}
	if inv.hasRetryKey && (len(inv.RetryKey) > 256 || !isVisibleASCII(inv.RetryKey)) {
		return &usageError{msg: "--idempotency-key needs 1 to 256 visible ASCII characters without spaces"}
	}
	if (inv.hasJSON || inv.JSONBody != "") && (inv.hasBodyFile || inv.BodyFile != "") {
		return &usageError{msg: "use either --json or --body-file, not both"}
	}
	if (inv.hasJSON || inv.JSONBody != "") && !inv.Action.HasBody {
		return &usageError{msg: "action does not accept --json"}
	}
	if (inv.hasBodyFile || inv.BodyFile != "") && !inv.Action.HasBody {
		return &usageError{msg: "action does not accept --body-file"}
	}
	if inv.hasJSON && strings.TrimSpace(inv.JSONBody) == "" {
		return &usageError{msg: "--json requires a non-empty JSON value"}
	}
	if inv.hasBodyFile && inv.BodyFile == "" {
		return &usageError{msg: "--body-file requires a file path"}
	}
	if (inv.hasFile || inv.File != "") && inv.Action.Upload == "" {
		return &usageError{msg: "action does not accept --file"}
	}
	if inv.Action.Upload != "" && inv.File == "" {
		return &usageError{msg: "--file is required for this action"}
	}
	return nil
}

// RequestURL expands positional slots and appends query parameters.
// Placeholders are filled positionally: the nth slot fills the nth
// {placeholder} in the path, so CLI names can be friendlier than the
// template (for example contact-id-or-email fills {contactId}).
func (inv *Invocation) RequestURL(endpoint string) (string, error) {
	path := inv.Action.Path
	pos := 0
	for {
		start := strings.IndexByte(path, '{')
		end := strings.IndexByte(path, '}')
		if start < 0 || end < 0 || end < start {
			break
		}
		if pos >= len(inv.Position) {
			return "", &usageError{msg: "not enough positional arguments"}
		}
		if inv.Position[pos] == "" || inv.Position[pos] == "." || inv.Position[pos] == ".." || hasControlChars(inv.Position[pos]) {
			return "", &usageError{msg: "path argument must be non-empty without dot segments or control characters"}
		}
		path = path[:start] + url.PathEscape(inv.Position[pos]) + path[end+1:]
		pos++
	}
	if strings.Contains(path, "{") {
		return "", &usageError{msg: "not enough positional arguments"}
	}
	u := strings.TrimRight(endpoint, "/") + path
	if len(inv.queryValues) > 0 {
		u += "?" + inv.queryValues.Encode()
	} else if len(inv.Queries) > 0 {
		values := url.Values{}
		for k, v := range inv.Queries {
			values.Set(k, v)
		}
		u += "?" + values.Encode()
	}
	return u, nil
}

// BuildBody assembles the request body. --json and --body-file provide raw
// JSON, --set entries merge over it (values parsed as JSON when possible).
func (inv *Invocation) BuildBody() (body []byte, contentType string, err error) {
	if inv.Action.Upload != "" {
		return inv.buildFileBody()
	}
	if !inv.Action.HasBody {
		return nil, "", nil
	}
	merged := map[string]any{}
	if inv.JSONBody != "" {
		raw := []byte(inv.JSONBody)
		if err := json.Unmarshal(raw, &merged); err != nil {
			var arr []any
			if jerr := json.Unmarshal(raw, &arr); jerr != nil {
				return nil, "", fmt.Errorf("invalid --json: %w", err)
			}
			if arr == nil {
				return nil, "", fmt.Errorf("invalid --json: body must be a JSON object or array")
			}
			if len(inv.Sets) > 0 {
				return nil, "", &usageError{msg: "--set cannot be combined with a JSON array body"}
			}
			return raw, "application/json", nil
		}
		if merged == nil {
			return nil, "", fmt.Errorf("invalid --json: body must be a JSON object or array")
		}
	}
	if inv.BodyFile != "" {
		raw, err := readBoundedFile(inv.BodyFile, maxRequestFileBytes)
		if err != nil {
			return nil, "", fmt.Errorf("cannot read --body-file: %w", err)
		}
		merged = map[string]any{}
		if err := json.Unmarshal(raw, &merged); err != nil {
			// A top-level array (batch send) is valid too.
			var arr []any
			if jerr := json.Unmarshal(raw, &arr); jerr != nil {
				return nil, "", fmt.Errorf("invalid --body-file JSON: %w", jerr)
			}
			if arr == nil {
				return nil, "", fmt.Errorf("invalid --body-file JSON: body must be a JSON object or array")
			}
			if len(inv.Sets) > 0 {
				return nil, "", &usageError{msg: "--set cannot be combined with a JSON array body"}
			}
			return raw, "application/json", nil
		}
		if merged == nil {
			return nil, "", fmt.Errorf("invalid --body-file JSON: body must be a JSON object or array")
		}
	}
	for k, v := range inv.Sets {
		merged[k] = coerceValue(v)
	}
	if len(merged) == 0 && !inv.hasJSON && !inv.hasBodyFile {
		return nil, "", nil
	}
	raw, err := json.Marshal(merged)
	if err != nil {
		return nil, "", err
	}
	return raw, "application/json", nil
}

func (inv *Invocation) buildFileBody() ([]byte, string, error) {
	if inv.File == "" {
		return nil, "", &usageError{msg: "--file is required for this action"}
	}
	kind, param, _ := strings.Cut(inv.Action.Upload, ":")
	switch kind {
	case "raw":
		raw, err := readBoundedFile(inv.File, maxRequestFileBytes)
		if err != nil {
			return nil, "", fmt.Errorf("cannot read --file: %w", err)
		}
		return raw, param, nil
	case "form":
		var buf bytes.Buffer
		writer := multipart.NewWriter(&buf)
		keys := make([]string, 0, len(inv.Sets))
		for k := range inv.Sets {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			if hasControlChars(k) {
				return nil, "", &usageError{msg: "form field names must not contain control characters"}
			}
			if err := writer.WriteField(k, inv.Sets[k]); err != nil {
				return nil, "", err
			}
		}
		raw, err := readBoundedFile(inv.File, maxRequestFileBytes)
		if err != nil {
			return nil, "", fmt.Errorf("cannot read --file: %w", err)
		}
		part, err := writer.CreateFormFile(param, sanitizeMultipartFilename(filepath.Base(inv.File)))
		if err != nil {
			return nil, "", err
		}
		if _, err := part.Write(raw); err != nil {
			return nil, "", err
		}
		if err := writer.Close(); err != nil {
			return nil, "", err
		}
		return buf.Bytes(), writer.FormDataContentType(), nil
	default:
		return nil, "", fmt.Errorf("unsupported upload for this action")
	}
}

// coerceValue parses a --set value as JSON when possible, else keeps text.
func coerceValue(value string) any {
	var parsed any
	if err := json.Unmarshal([]byte(value), &parsed); err == nil {
		return parsed
	}
	return value
}

func checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return fmt.Errorf("stopped after 10 redirects")
	}
	if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
		return fmt.Errorf("refusing redirect to unsupported scheme %s", req.URL.Scheme)
	}
	if req.URL.Host == "" || req.URL.Hostname() == "" {
		return fmt.Errorf("refusing redirect without hostname")
	}
	if req.URL.User != nil {
		return fmt.Errorf("refusing redirect containing embedded credentials")
	}
	initial := via[0]
	prev := via[len(via)-1]
	if (initial.URL.Scheme == "https" || prev.URL.Scheme == "https") && req.URL.Scheme != "https" {
		return fmt.Errorf("refusing redirect from HTTPS to %s", req.URL.Scheme)
	}
	sameOriginChain := strings.EqualFold(req.URL.Host, initial.URL.Host) &&
		strings.EqualFold(req.URL.Scheme, initial.URL.Scheme)
	if sameOriginChain {
		for _, hop := range via[1:] {
			if !strings.EqualFold(hop.URL.Host, initial.URL.Host) ||
				!strings.EqualFold(hop.URL.Scheme, initial.URL.Scheme) {
				sameOriginChain = false
				break
			}
		}
	}
	if !sameOriginChain {
		req.Header.Del("Authorization")
	}
	return nil
}

// Do executes the invocation against the API.
func (inv *Invocation) Do(cfg Config) ([]byte, int, error) {
	target, err := inv.RequestURL(cfg.Endpoint)
	if err != nil {
		return nil, 0, err
	}
	body, contentType, err := inv.BuildBody()
	if err != nil {
		return nil, 0, err
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	request, err := http.NewRequest(inv.Action.Method, target, reader)
	if err != nil {
		return nil, 0, err
	}
	request.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	request.Header.Set("Accept", "application/json")
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	if inv.RetryKey != "" {
		request.Header.Set("Idempotency-Key", inv.RetryKey)
	}
	client := &http.Client{
		Timeout:       cfg.Timeout,
		CheckRedirect: checkRedirect,
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, 0, err
	}
	defer response.Body.Close()
	const maxResponseBytes = 20 << 20
	if response.ContentLength > maxResponseBytes {
		return nil, response.StatusCode, fmt.Errorf("response exceeds %d-byte limit", maxResponseBytes)
	}
	payload, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes+1))
	if err != nil {
		return nil, 0, err
	}
	if len(payload) > maxResponseBytes {
		return nil, response.StatusCode, fmt.Errorf("response exceeds %d-byte limit", maxResponseBytes)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return payload, response.StatusCode, &httpError{Status: response.StatusCode, Body: payload}
	}
	return payload, response.StatusCode, nil
}

func writeLine(out io.Writer, data []byte) error {
	if len(data) > 0 {
		if _, err := out.Write(data); err != nil {
			return err
		}
	}
	_, err := out.Write([]byte{'\n'})
	return err
}

// PrintJSON writes payload pretty (or compact) to stdout.
func PrintJSON(out io.Writer, payload []byte, compact bool) error {
	trimmed := bytes.TrimSpace(payload)
	if compact || len(trimmed) == 0 {
		return writeLine(out, trimmed)
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, trimmed, "", "  "); err != nil {
		return writeLine(out, trimmed)
	}
	return writeLine(out, pretty.Bytes())
}
