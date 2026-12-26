#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace tinydb::cli {

struct RemoteCredentials {
    std::string url;
    std::string token;
};

struct RemoteCell {
    std::string type; // NULL, INT64, DOUBLE, VARCHAR, BOOL, BLOB, TIMESTAMP, DATE, JSON, NUMERIC, UUID
    bool is_null{false};
    std::string text; // canonical text representation
};

struct RemoteQueryResult {
    bool ok{false};
    int http_status{0};
    std::string session_id;
    std::string kind; // "result_set", "update_ok", "error"
    std::vector<std::string> columns;
    std::vector<std::string> column_types;
    std::vector<std::vector<RemoteCell>> cells;
    int64_t affected_rows{0};
    bool used_index{false};
    double elapsed_ms{0.0};
    std::string message;
    std::string error;
};

struct RemoteHealthResult {
    bool ok{false};
    int http_status{0};
    std::string uid;
    std::string db_scope;
    std::string role;
    std::string error;
};

struct RemoteDatabaseEntry {
    std::string name;
    int64_t size_bytes{0};
    int64_t last_modified_ms{0};
};

struct RemoteDatabasesResult {
    bool ok{false};
    int http_status{0};
    std::vector<RemoteDatabaseEntry> databases;
    std::string error;
};

struct RemoteColumnInfo {
    std::string name;
    std::string type;
    bool nullable{true};
    bool primary_key{false};
    bool indexed{false};
};

struct RemoteTableInfo {
    std::string name;
    std::vector<RemoteColumnInfo> columns;
};

struct RemoteSchemaResult {
    bool ok{false};
    int http_status{0};
    std::string session_id;
    std::vector<RemoteTableInfo> tables;
    std::string error;
};

struct HttpResponse {
    bool ok{false};
    int status{0};
    std::string body;
    std::string error;
};

// Minimal JSON string escaping/parsing helpers reused by CLI & PG proxy.
std::string json_escape(const std::string& input);

// Credentials persistence (~/.tinydb/credentials.json, mode 0600 on POSIX).
std::filesystem::path default_credentials_path();
std::optional<RemoteCredentials> load_credentials(
    const std::filesystem::path& path = default_credentials_path());
bool save_credentials(
    const RemoteCredentials& creds,
    const std::filesystem::path& path = default_credentials_path(),
    std::string* error_out = nullptr);

// Zero-dep HTTPS helpers via OS `curl` subprocess with secret header passed via stdin config.
HttpResponse http_get_json(const std::string& url,
                           const std::string& bearer_token,
                           int timeout_sec = 30);
HttpResponse http_post_json(const std::string& url,
                            const std::string& bearer_token,
                            const std::string& json_body,
                            int timeout_sec = 30);

class RemoteClient {
public:
    RemoteClient(std::string base_url, std::string bearer_token);

    [[nodiscard]] const std::string& base_url() const { return base_url_; }

    [[nodiscard]] RemoteHealthResult health() const;
    [[nodiscard]] RemoteDatabasesResult list_databases() const;
    [[nodiscard]] RemoteSchemaResult schema(const std::string& db,
                                            const std::string& session_id = "") const;
    [[nodiscard]] RemoteQueryResult query(
        const std::string& db,
        const std::string& sql,
        const std::vector<std::optional<std::string>>& params = {},
        const std::string& session_id = "") const;
    bool close_session(const std::string& session_id) const;

private:
    std::string base_url_;
    std::string bearer_token_;
};

} // namespace tinydb::cli
