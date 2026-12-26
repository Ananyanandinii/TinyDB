#include "tinydb/cli/remote_client.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <map>
#include <sstream>
#include <variant>

#if !defined(_WIN32)
#include <fcntl.h>
#include <poll.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace tinydb::cli {

namespace {

// Minimal RFC 8259 JSON DOM for decoding /api/v1/* responses without external dependencies.
struct JsonVal;
using JsonArray = std::vector<JsonVal>;
using JsonObject = std::map<std::string, JsonVal>;
struct JsonVal {
    std::variant<std::nullptr_t, bool, double, std::string, JsonArray, JsonObject> data{nullptr};

    [[nodiscard]] bool is_object() const { return std::holds_alternative<JsonObject>(data); }
    [[nodiscard]] bool is_array() const { return std::holds_alternative<JsonArray>(data); }
    [[nodiscard]] bool is_string() const { return std::holds_alternative<std::string>(data); }
    [[nodiscard]] bool is_bool() const { return std::holds_alternative<bool>(data); }
    [[nodiscard]] bool is_number() const { return std::holds_alternative<double>(data); }
    [[nodiscard]] bool is_null() const { return std::holds_alternative<std::nullptr_t>(data); }

    [[nodiscard]] const JsonVal* find(const std::string& key) const
    {
        if (!is_object()) {
            return nullptr;
        }
        const auto& obj = std::get<JsonObject>(data);
        const auto it = obj.find(key);
        return it == obj.end() ? nullptr : &it->second;
    }

    [[nodiscard]] std::string as_string(const std::string& fallback = "") const
    {
        if (is_string()) {
            return std::get<std::string>(data);
        }
        if (is_bool()) {
            return std::get<bool>(data) ? "true" : "false";
        }
        if (is_number()) {
            const double v = std::get<double>(data);
            const auto iv = static_cast<int64_t>(v);
            if (static_cast<double>(iv) == v) {
                return std::to_string(iv);
            }
            std::ostringstream oss;
            oss << v;
            return oss.str();
        }
        return fallback;
    }

    [[nodiscard]] bool as_bool(bool fallback = false) const
    {
        return is_bool() ? std::get<bool>(data) : fallback;
    }

    [[nodiscard]] double as_double(double fallback = 0.0) const
    {
        return is_number() ? std::get<double>(data) : fallback;
    }

    [[nodiscard]] int64_t as_i64(int64_t fallback = 0) const
    {
        if (is_number()) {
            return static_cast<int64_t>(std::get<double>(data));
        }
        if (is_string()) {
            try {
                return std::stoll(std::get<std::string>(data));
            } catch (...) {
                return fallback;
            }
        }
        return fallback;
    }
};

class JsonParser {
public:
    explicit JsonParser(const std::string& src) : src_(src) {}

    bool parse(JsonVal& out)
    {
        skip_ws();
        if (!parse_value(out)) {
            return false;
        }
        skip_ws();
        return pos_ == src_.size();
    }

private:
    void skip_ws()
    {
        while (pos_ < src_.size() &&
               std::isspace(static_cast<unsigned char>(src_[pos_])) != 0) {
            ++pos_;
        }
    }

    static void append_utf8(std::string& out, uint32_t cp)
    {
        if (cp <= 0x7Fu) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FFu) {
            out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        } else if (cp <= 0xFFFFu) {
            out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        } else {
            out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        }
    }

    bool parse_hex4(uint32_t& out)
    {
        if (pos_ + 4 > src_.size()) {
            return false;
        }
        uint32_t val = 0;
        for (int i = 0; i < 4; ++i) {
            const char c = src_[pos_++];
            val <<= 4;
            if (c >= '0' && c <= '9') {
                val |= static_cast<uint32_t>(c - '0');
            } else if (c >= 'a' && c <= 'f') {
                val |= static_cast<uint32_t>(10 + (c - 'a'));
            } else if (c >= 'A' && c <= 'F') {
                val |= static_cast<uint32_t>(10 + (c - 'A'));
            } else {
                return false;
            }
        }
        out = val;
        return true;
    }

    bool parse_string(std::string& out)
    {
        if (pos_ >= src_.size() || src_[pos_] != '"') {
            return false;
        }
        ++pos_;
        out.clear();
        while (pos_ < src_.size()) {
            const char c = src_[pos_++];
            if (c == '"') {
                return true;
            }
            if (c == '\\') {
                if (pos_ >= src_.size()) {
                    return false;
                }
                const char esc = src_[pos_++];
                switch (esc) {
                case '"': out.push_back('"'); break;
                case '\\': out.push_back('\\'); break;
                case '/': out.push_back('/'); break;
                case 'b': out.push_back('\b'); break;
                case 'f': out.push_back('\f'); break;
                case 'n': out.push_back('\n'); break;
                case 'r': out.push_back('\r'); break;
                case 't': out.push_back('\t'); break;
                case 'u': {
                    uint32_t cp = 0;
                    if (!parse_hex4(cp)) {
                        return false;
                    }
                    if (cp >= 0xD800u && cp <= 0xDBFFu && pos_ + 2 <= src_.size() &&
                        src_[pos_] == '\\' && src_[pos_ + 1] == 'u') {
                        pos_ += 2;
                        uint32_t low = 0;
                        if (!parse_hex4(low)) {
                            return false;
                        }
                        if (low >= 0xDC00u && low <= 0xDFFFu) {
                            cp = 0x10000u + (((cp - 0xD800u) << 10) | (low - 0xDC00u));
                        }
                    }
                    append_utf8(out, cp);
                    break;
                }
                default:
                    return false;
                }
            } else {
                out.push_back(c);
            }
        }
        return false;
    }

    bool parse_number(JsonVal& out)
    {
        const std::size_t start = pos_;
        if (pos_ < src_.size() && src_[pos_] == '-') {
            ++pos_;
        }
        if (pos_ >= src_.size()) {
            return false;
        }
        if (src_[pos_] == '0') {
            ++pos_;
        } else if (std::isdigit(static_cast<unsigned char>(src_[pos_])) != 0) {
            while (pos_ < src_.size() &&
                   std::isdigit(static_cast<unsigned char>(src_[pos_])) != 0) {
                ++pos_;
            }
        } else {
            return false;
        }
        if (pos_ < src_.size() && src_[pos_] == '.') {
            ++pos_;
            if (pos_ >= src_.size() ||
                std::isdigit(static_cast<unsigned char>(src_[pos_])) == 0) {
                return false;
            }
            while (pos_ < src_.size() &&
                   std::isdigit(static_cast<unsigned char>(src_[pos_])) != 0) {
                ++pos_;
            }
        }
        if (pos_ < src_.size() && (src_[pos_] == 'e' || src_[pos_] == 'E')) {
            ++pos_;
            if (pos_ < src_.size() && (src_[pos_] == '+' || src_[pos_] == '-')) {
                ++pos_;
            }
            if (pos_ >= src_.size() ||
                std::isdigit(static_cast<unsigned char>(src_[pos_])) == 0) {
                return false;
            }
            while (pos_ < src_.size() &&
                   std::isdigit(static_cast<unsigned char>(src_[pos_])) != 0) {
                ++pos_;
            }
        }
        const std::string tok = src_.substr(start, pos_ - start);
        try {
            out.data = std::stod(tok);
            return true;
        } catch (...) {
            return false;
        }
    }

    bool parse_array(JsonVal& out)
    {
        ++pos_; // skip '['
        JsonArray arr;
        skip_ws();
        if (pos_ < src_.size() && src_[pos_] == ']') {
            ++pos_;
            out.data = std::move(arr);
            return true;
        }
        while (pos_ < src_.size()) {
            skip_ws();
            JsonVal elem;
            if (!parse_value(elem)) {
                return false;
            }
            arr.push_back(std::move(elem));
            skip_ws();
            if (pos_ < src_.size() && src_[pos_] == ',') {
                ++pos_;
                continue;
            }
            if (pos_ < src_.size() && src_[pos_] == ']') {
                ++pos_;
                out.data = std::move(arr);
                return true;
            }
            return false;
        }
        return false;
    }

    bool parse_object(JsonVal& out)
    {
        ++pos_; // skip '{'
        JsonObject obj;
        skip_ws();
        if (pos_ < src_.size() && src_[pos_] == '}') {
            ++pos_;
            out.data = std::move(obj);
            return true;
        }
        while (pos_ < src_.size()) {
            skip_ws();
            std::string key;
            if (!parse_string(key)) {
                return false;
            }
            skip_ws();
            if (pos_ >= src_.size() || src_[pos_] != ':') {
                return false;
            }
            ++pos_;
            skip_ws();
            JsonVal val;
            if (!parse_value(val)) {
                return false;
            }
            obj[std::move(key)] = std::move(val);
            skip_ws();
            if (pos_ < src_.size() && src_[pos_] == ',') {
                ++pos_;
                continue;
            }
            if (pos_ < src_.size() && src_[pos_] == '}') {
                ++pos_;
                out.data = std::move(obj);
                return true;
            }
            return false;
        }
        return false;
    }

    bool parse_value(JsonVal& out)
    {
        if (pos_ >= src_.size()) {
            return false;
        }
        const char c = src_[pos_];
        if (c == '"') {
            std::string s;
            if (!parse_string(s)) {
                return false;
            }
            out.data = std::move(s);
            return true;
        }
        if (c == '{') {
            return parse_object(out);
        }
        if (c == '[') {
            return parse_array(out);
        }
        if (c == 't' && src_.compare(pos_, 4, "true") == 0) {
            pos_ += 4;
            out.data = true;
            return true;
        }
        if (c == 'f' && src_.compare(pos_, 5, "false") == 0) {
            pos_ += 5;
            out.data = false;
            return true;
        }
        if (c == 'n' && src_.compare(pos_, 4, "null") == 0) {
            pos_ += 4;
            out.data = nullptr;
            return true;
        }
        if (c == '-' || std::isdigit(static_cast<unsigned char>(c)) != 0) {
            return parse_number(out);
        }
        return false;
    }

    const std::string& src_;
    std::size_t pos_{0};
};

bool parse_json(const std::string& src, JsonVal& out)
{
    JsonParser p(src);
    return p.parse(out);
}

std::string strip_trailing_slashes(std::string url)
{
    while (!url.empty() && url.back() == '/') {
        url.pop_back();
    }
    return url;
}

std::string escape_curl_config_value(const std::string& s)
{
    std::string out;
    out.reserve(s.size() + 8);
    for (char c : s) {
        if (c == '\\' || c == '"') {
            out.push_back('\\');
            out.push_back(c);
        } else if (c == '\r' || c == '\n') {
            continue;
        } else {
            out.push_back(c);
        }
    }
    return out;
}

#if !defined(_WIN32)
bool write_all_fd(int fd, const char* data, std::size_t len)
{
    std::size_t written = 0;
    while (written < len) {
        const ssize_t n = ::write(fd, data + written, len - written);
        if (n <= 0) {
            return false;
        }
        written += static_cast<std::size_t>(n);
    }
    return true;
}

HttpResponse run_curl_posix(const std::string& method,
                            const std::string& url,
                            const std::string& bearer_token,
                            const std::optional<std::string>& json_body,
                            int timeout_sec)
{
    HttpResponse resp{};

    int stdin_pipe[2]{-1, -1};
    int stdout_pipe[2]{-1, -1};
    int stderr_pipe[2]{-1, -1};
    if (::pipe(stdin_pipe) != 0 || ::pipe(stdout_pipe) != 0 || ::pipe(stderr_pipe) != 0) {
        if (stdin_pipe[0] >= 0) { ::close(stdin_pipe[0]); ::close(stdin_pipe[1]); }
        if (stdout_pipe[0] >= 0) { ::close(stdout_pipe[0]); ::close(stdout_pipe[1]); }
        if (stderr_pipe[0] >= 0) { ::close(stderr_pipe[0]); ::close(stderr_pipe[1]); }
        resp.error = "Failed to create pipes for curl subprocess";
        return resp;
    }

    const pid_t pid = ::fork();
    if (pid < 0) {
        ::close(stdin_pipe[0]); ::close(stdin_pipe[1]);
        ::close(stdout_pipe[0]); ::close(stdout_pipe[1]);
        ::close(stderr_pipe[0]); ::close(stderr_pipe[1]);
        resp.error = "Failed to fork curl subprocess";
        return resp;
    }

    if (pid == 0) {
        ::dup2(stdin_pipe[0], STDIN_FILENO);
        ::dup2(stdout_pipe[1], STDOUT_FILENO);
        ::dup2(stderr_pipe[1], STDERR_FILENO);
        ::close(stdin_pipe[0]); ::close(stdin_pipe[1]);
        ::close(stdout_pipe[0]); ::close(stdout_pipe[1]);
        ::close(stderr_pipe[0]); ::close(stderr_pipe[1]);

        const std::string timeout_str = std::to_string(std::max(1, timeout_sec));
        std::vector<std::string> args = {
            "curl", "-sS", "--max-time", timeout_str, "-X", method,
            "-w", "\n%{http_code}", "-K", "-"
        };
        std::vector<char*> argv;
        argv.reserve(args.size() + 1);
        for (auto& a : args) {
            argv.push_back(a.data());
        }
        argv.push_back(nullptr);
        ::execvp("curl", argv.data());
        _exit(127);
    }

    ::close(stdin_pipe[0]);
    ::close(stdout_pipe[1]);
    ::close(stderr_pipe[1]);

    // Pass URL, Bearer token, and optional JSON payload via stdin curl config (-K -)
    // so secrets are never exposed on the process command line (`ps`).
    std::string cfg;
    cfg += "url = \"" + escape_curl_config_value(url) + "\"\n";
    if (!bearer_token.empty()) {
        cfg += "header = \"Authorization: Bearer " +
               escape_curl_config_value(bearer_token) + "\"\n";
    }
    if (json_body.has_value()) {
        cfg += "header = \"Content-Type: application/json\"\n";
        cfg += "data-raw = \"" + escape_curl_config_value(*json_body) + "\"\n";
    }
    (void)write_all_fd(stdin_pipe[1], cfg.data(), cfg.size());
    ::close(stdin_pipe[1]);

    // Drain stdout and stderr concurrently with poll() to prevent pipe deadlocks.
    std::string out_buf;
    std::string err_buf;
    std::array<char, 4096> tmp{};
    bool out_open = true;
    bool err_open = true;
    while (out_open || err_open) {
        std::array<struct pollfd, 2> fds{};
        nfds_t nfds = 0;
        const int out_idx = out_open ? static_cast<int>(nfds) : -1;
        if (out_open) {
            fds[nfds].fd = stdout_pipe[0];
            fds[nfds].events = POLLIN;
            ++nfds;
        }
        const int err_idx = err_open ? static_cast<int>(nfds) : -1;
        if (err_open) {
            fds[nfds].fd = stderr_pipe[0];
            fds[nfds].events = POLLIN;
            ++nfds;
        }
        const int rc = ::poll(fds.data(), nfds, (std::max(1, timeout_sec) + 5) * 1000);
        if (rc <= 0) {
            break;
        }
        if (out_idx >= 0 && (fds[static_cast<std::size_t>(out_idx)].revents & (POLLIN | POLLHUP)) != 0) {
            const ssize_t n = ::read(stdout_pipe[0], tmp.data(), tmp.size());
            if (n <= 0) {
                out_open = false;
            } else {
                out_buf.append(tmp.data(), static_cast<std::size_t>(n));
            }
        }
        if (err_idx >= 0 && (fds[static_cast<std::size_t>(err_idx)].revents & (POLLIN | POLLHUP)) != 0) {
            const ssize_t n = ::read(stderr_pipe[0], tmp.data(), tmp.size());
            if (n <= 0) {
                err_open = false;
            } else {
                err_buf.append(tmp.data(), static_cast<std::size_t>(n));
            }
        }
    }
    ::close(stdout_pipe[0]);
    ::close(stderr_pipe[0]);

    int status = 0;
    ::waitpid(pid, &status, 0);
    if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        resp.error = err_buf.empty() ? "curl request failed" : err_buf;
        while (!resp.error.empty() &&
               (resp.error.back() == '\n' || resp.error.back() == '\r')) {
            resp.error.pop_back();
        }
        return resp;
    }

    const std::size_t nl = out_buf.rfind('\n');
    if (nl == std::string::npos) {
        resp.error = "Malformed HTTP status trailer from curl";
        return resp;
    }
    resp.body = out_buf.substr(0, nl);
    try {
        resp.status = std::stoi(out_buf.substr(nl + 1));
    } catch (...) {
        resp.status = 0;
    }
    resp.ok = (resp.status >= 200 && resp.status < 300);
    return resp;
}
#endif

std::string build_params_json(const std::vector<std::optional<std::string>>& params)
{
    std::string out = "[";
    for (std::size_t i = 0; i < params.size(); ++i) {
        if (i > 0) {
            out += ",";
        }
        if (!params[i].has_value()) {
            out += "null";
        } else {
            out += "\"" + json_escape(*params[i]) + "\"";
        }
    }
    out += "]";
    return out;
}

std::string url_encode_query(const std::string& raw)
{
    static constexpr char kHex[] = "0123456789ABCDEF";
    std::string out;
    out.reserve(raw.size());
    for (char ch : raw) {
        const auto c = static_cast<unsigned char>(ch);
        if (std::isalnum(c) != 0 || c == '-' || c == '_' || c == '.' || c == '~') {
            out.push_back(static_cast<char>(c));
        } else {
            out.push_back('%');
            out.push_back(kHex[(c >> 4) & 0x0Fu]);
            out.push_back(kHex[c & 0x0Fu]);
        }
    }
    return out;
}

} // namespace

std::string json_escape(const std::string& input)
{
    static constexpr char kHex[] = "0123456789abcdef";
    std::string out;
    out.reserve(input.size() + 8);
    for (char ch : input) {
        const auto c = static_cast<unsigned char>(ch);
        switch (c) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\b': out += "\\b"; break;
        case '\f': out += "\\f"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20u) {
                out += "\\u00";
                out.push_back(kHex[(c >> 4) & 0x0Fu]);
                out.push_back(kHex[c & 0x0Fu]);
            } else {
                out.push_back(static_cast<char>(c));
            }
            break;
        }
    }
    return out;
}

std::filesystem::path default_credentials_path()
{
#if defined(_WIN32)
    const char* home = std::getenv("USERPROFILE");
#else
    const char* home = std::getenv("HOME");
#endif
    if (home == nullptr || home[0] == '\0') {
        return std::filesystem::path(".tinydb") / "credentials.json";
    }
    return std::filesystem::path(home) / ".tinydb" / "credentials.json";
}

std::optional<RemoteCredentials> load_credentials(const std::filesystem::path& path)
{
    std::ifstream in(path);
    if (!in.is_open()) {
        return std::nullopt;
    }
    std::ostringstream oss;
    oss << in.rdbuf();
    JsonVal root;
    if (!parse_json(oss.str(), root) || !root.is_object()) {
        return std::nullopt;
    }
    const auto* url_v = root.find("url");
    const auto* tok_v = root.find("token");
    if (url_v == nullptr || tok_v == nullptr || !url_v->is_string() || !tok_v->is_string()) {
        return std::nullopt;
    }
    RemoteCredentials creds{};
    creds.url = strip_trailing_slashes(url_v->as_string());
    creds.token = tok_v->as_string();
    if (creds.url.empty() || creds.token.empty()) {
        return std::nullopt;
    }
    return creds;
}

bool save_credentials(const RemoteCredentials& creds,
                      const std::filesystem::path& path,
                      std::string* error_out)
{
    std::error_code ec;
    const auto parent = path.parent_path();
    if (!parent.empty()) {
        std::filesystem::create_directories(parent, ec);
        if (ec) {
            if (error_out != nullptr) {
                *error_out = "Failed to create credentials directory: " + ec.message();
            }
            return false;
        }
#if !defined(_WIN32)
        ::chmod(parent.c_str(), 0700);
#endif
    }

    const std::string payload =
        "{\n  \"url\": \"" + json_escape(strip_trailing_slashes(creds.url)) +
        "\",\n  \"token\": \"" + json_escape(creds.token) + "\"\n}\n";

#if !defined(_WIN32)
    const int fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0) {
        if (error_out != nullptr) {
            *error_out = "Failed to open credentials file for writing.";
        }
        return false;
    }
    const bool ok = write_all_fd(fd, payload.data(), payload.size());
    ::fchmod(fd, 0600);
    ::close(fd);
    if (!ok) {
        if (error_out != nullptr) {
            *error_out = "Failed to write credentials file.";
        }
        return false;
    }
#else
    std::ofstream out(path, std::ios::trunc);
    if (!out.is_open()) {
        if (error_out != nullptr) {
            *error_out = "Failed to open credentials file for writing.";
        }
        return false;
    }
    out << payload;
#endif
    return true;
}

HttpResponse http_get_json(const std::string& url,
                           const std::string& bearer_token,
                           int timeout_sec)
{
#if !defined(_WIN32)
    return run_curl_posix("GET", url, bearer_token, std::nullopt, timeout_sec);
#else
    (void)url;
    (void)bearer_token;
    (void)timeout_sec;
    HttpResponse resp{};
    resp.error = "HTTPS remote client is not implemented for this platform build";
    return resp;
#endif
}

HttpResponse http_post_json(const std::string& url,
                            const std::string& bearer_token,
                            const std::string& json_body,
                            int timeout_sec)
{
#if !defined(_WIN32)
    return run_curl_posix("POST", url, bearer_token, json_body, timeout_sec);
#else
    (void)url;
    (void)bearer_token;
    (void)json_body;
    (void)timeout_sec;
    HttpResponse resp{};
    resp.error = "HTTPS remote client is not implemented for this platform build";
    return resp;
#endif
}

RemoteClient::RemoteClient(std::string base_url, std::string bearer_token)
    : base_url_(strip_trailing_slashes(std::move(base_url))),
      bearer_token_(std::move(bearer_token))
{
}

RemoteHealthResult RemoteClient::health() const
{
    RemoteHealthResult out{};
    const auto resp = http_get_json(base_url_ + "/api/v1/health", bearer_token_);
    out.http_status = resp.status;
    if (!resp.error.empty() && resp.body.empty()) {
        out.error = resp.error;
        return out;
    }
    JsonVal root;
    if (!parse_json(resp.body, root) || !root.is_object()) {
        out.error = resp.body.empty() ? resp.error : ("Invalid JSON response: " + resp.body);
        return out;
    }
    out.ok = resp.ok && (root.find("ok") != nullptr && root.find("ok")->as_bool());
    if (const auto* v = root.find("uid")) { out.uid = v->as_string(); }
    if (const auto* v = root.find("dbScope")) { out.db_scope = v->as_string(); }
    if (const auto* v = root.find("role")) { out.role = v->as_string(); }
    if (const auto* v = root.find("error")) { out.error = v->as_string(); }
    return out;
}

RemoteDatabasesResult RemoteClient::list_databases() const
{
    RemoteDatabasesResult out{};
    const auto resp = http_get_json(base_url_ + "/api/v1/databases", bearer_token_);
    out.http_status = resp.status;
    if (!resp.error.empty() && resp.body.empty()) {
        out.error = resp.error;
        return out;
    }
    JsonVal root;
    if (!parse_json(resp.body, root) || !root.is_object()) {
        out.error = resp.body.empty() ? resp.error : "Invalid JSON response";
        return out;
    }
    out.ok = resp.ok && (root.find("ok") != nullptr && root.find("ok")->as_bool());
    if (const auto* err = root.find("error")) { out.error = err->as_string(); }
    if (const auto* dbs = root.find("databases"); dbs != nullptr && dbs->is_array()) {
        for (const auto& item : std::get<JsonArray>(dbs->data)) {
            if (!item.is_object()) {
                continue;
            }
            RemoteDatabaseEntry entry{};
            if (const auto* v = item.find("name")) { entry.name = v->as_string(); }
            if (const auto* v = item.find("sizeBytes")) { entry.size_bytes = v->as_i64(); }
            if (const auto* v = item.find("lastModifiedMs")) { entry.last_modified_ms = v->as_i64(); }
            out.databases.push_back(std::move(entry));
        }
    }
    return out;
}

RemoteSchemaResult RemoteClient::schema(const std::string& db,
                                        const std::string& session_id) const
{
    RemoteSchemaResult out{};
    std::string url = base_url_ + "/api/v1/schema?db=" + url_encode_query(db);
    if (!session_id.empty()) {
        url += "&sessionId=" + url_encode_query(session_id);
    }
    const auto resp = http_get_json(url, bearer_token_);
    out.http_status = resp.status;
    if (!resp.error.empty() && resp.body.empty()) {
        out.error = resp.error;
        return out;
    }
    JsonVal root;
    if (!parse_json(resp.body, root) || !root.is_object()) {
        out.error = resp.body.empty() ? resp.error : "Invalid JSON response";
        return out;
    }
    out.ok = resp.ok && (root.find("ok") != nullptr && root.find("ok")->as_bool());
    if (const auto* v = root.find("sessionId")) { out.session_id = v->as_string(); }
    if (const auto* v = root.find("error")) { out.error = v->as_string(); }
    if (const auto* sc = root.find("schema"); sc != nullptr && sc->is_object()) {
        if (const auto* tbls = sc->find("tables"); tbls != nullptr && tbls->is_array()) {
            for (const auto& t : std::get<JsonArray>(tbls->data)) {
                if (!t.is_object()) {
                    continue;
                }
                RemoteTableInfo tinfo{};
                if (const auto* v = t.find("name")) { tinfo.name = v->as_string(); }
                if (const auto* cols = t.find("columns"); cols != nullptr && cols->is_array()) {
                    for (const auto& c : std::get<JsonArray>(cols->data)) {
                        if (!c.is_object()) {
                            continue;
                        }
                        RemoteColumnInfo cinfo{};
                        if (const auto* v = c.find("name")) { cinfo.name = v->as_string(); }
                        if (const auto* v = c.find("type")) { cinfo.type = v->as_string(); }
                        if (const auto* v = c.find("nullable")) { cinfo.nullable = v->as_bool(true); }
                        if (const auto* v = c.find("primaryKey")) { cinfo.primary_key = v->as_bool(false); }
                        if (const auto* v = c.find("indexed")) { cinfo.indexed = v->as_bool(false); }
                        tinfo.columns.push_back(std::move(cinfo));
                    }
                }
                out.tables.push_back(std::move(tinfo));
            }
        }
    }
    return out;
}

RemoteQueryResult RemoteClient::query(
    const std::string& db,
    const std::string& sql,
    const std::vector<std::optional<std::string>>& params,
    const std::string& session_id) const
{
    RemoteQueryResult out{};
    std::string body = "{\"db\":\"" + json_escape(db) + "\",\"sql\":\"" + json_escape(sql) + "\"";
    if (!params.empty()) {
        body += ",\"params\":" + build_params_json(params);
    }
    if (!session_id.empty()) {
        body += ",\"sessionId\":\"" + json_escape(session_id) + "\"";
    }
    body += "}";

    const auto resp = http_post_json(base_url_ + "/api/v1/query", bearer_token_, body);
    out.http_status = resp.status;
    if (!resp.error.empty() && resp.body.empty()) {
        out.error = resp.error;
        return out;
    }
    JsonVal root;
    if (!parse_json(resp.body, root) || !root.is_object()) {
        out.error = resp.body.empty() ? resp.error : ("Invalid JSON response: " + resp.body);
        return out;
    }
    out.ok = resp.ok && (root.find("ok") != nullptr && root.find("ok")->as_bool());
    if (const auto* v = root.find("sessionId")) { out.session_id = v->as_string(); }
    if (const auto* v = root.find("kind")) { out.kind = v->as_string(); }
    if (const auto* v = root.find("affectedRows")) { out.affected_rows = v->as_i64(); }
    if (const auto* v = root.find("usedIndex")) { out.used_index = v->as_bool(); }
    if (const auto* v = root.find("elapsedMs")) { out.elapsed_ms = v->as_double(); }
    if (const auto* v = root.find("message")) { out.message = v->as_string(); }
    if (const auto* v = root.find("error")) { out.error = v->as_string(); }

    if (const auto* cols = root.find("columns"); cols != nullptr && cols->is_array()) {
        for (const auto& c : std::get<JsonArray>(cols->data)) {
            out.columns.push_back(c.as_string());
        }
    }
    if (const auto* ctypes = root.find("columnTypes"); ctypes != nullptr && ctypes->is_array()) {
        for (const auto& ct : std::get<JsonArray>(ctypes->data)) {
            out.column_types.push_back(ct.as_string());
        }
    }
    if (const auto* cells = root.find("cells"); cells != nullptr && cells->is_array()) {
        for (const auto& row_v : std::get<JsonArray>(cells->data)) {
            if (!row_v.is_array()) {
                continue;
            }
            std::vector<RemoteCell> row;
            for (const auto& cell_v : std::get<JsonArray>(row_v.data)) {
                RemoteCell cell{};
                if (cell_v.is_object()) {
                    const auto* tv = cell_v.find("type");
                    const auto* vv = cell_v.find("value");
                    cell.type = tv != nullptr ? tv->as_string("VARCHAR") : "VARCHAR";
                    if (vv == nullptr || vv->is_null() || cell.type == "NULL") {
                        cell.is_null = true;
                    } else {
                        cell.is_null = false;
                        cell.text = vv->as_string();
                    }
                } else if (cell_v.is_null()) {
                    cell.type = "NULL";
                    cell.is_null = true;
                } else {
                    cell.type = "VARCHAR";
                    cell.is_null = false;
                    cell.text = cell_v.as_string();
                }
                row.push_back(std::move(cell));
            }
            out.cells.push_back(std::move(row));
        }
    } else if (const auto* rows = root.find("rows"); rows != nullptr && rows->is_array()) {
        for (const auto& row_v : std::get<JsonArray>(rows->data)) {
            if (!row_v.is_array()) {
                continue;
            }
            std::vector<RemoteCell> row;
            std::size_t col_idx = 0;
            for (const auto& val_v : std::get<JsonArray>(row_v.data)) {
                RemoteCell cell{};
                cell.type = col_idx < out.column_types.size() ? out.column_types[col_idx] : "VARCHAR";
                if (val_v.is_null()) {
                    cell.is_null = true;
                } else {
                    cell.text = val_v.as_string();
                }
                row.push_back(std::move(cell));
                ++col_idx;
            }
            out.cells.push_back(std::move(row));
        }
    }

    if (!out.ok && out.error.empty() && !out.message.empty()) {
        out.error = out.message;
    }
    return out;
}

bool RemoteClient::close_session(const std::string& session_id) const
{
    if (session_id.empty()) {
        return true;
    }
    const std::string body = "{\"sessionId\":\"" + json_escape(session_id) + "\"}";
    const auto resp = http_post_json(base_url_ + "/api/v1/session/close", bearer_token_, body, 10);
    return resp.ok;
}

} // namespace tinydb::cli
