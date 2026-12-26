#include "tinydb/cli/pg_proxy.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cstring>
#include <map>
#include <optional>
#include <sstream>
#include <vector>

#if !defined(_WIN32)
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace tinydb::cli {

namespace {

constexpr uint32_t kSslRequestCode = 80877103u;
constexpr uint32_t kCancelRequestCode = 80877102u;
constexpr uint32_t kProtocolV3Code = 196608u;

void append_be16(std::vector<uint8_t>& buf, uint16_t v)
{
    buf.push_back(static_cast<uint8_t>((v >> 8) & 0xFFu));
    buf.push_back(static_cast<uint8_t>(v & 0xFFu));
}

void append_be32(std::vector<uint8_t>& buf, uint32_t v)
{
    buf.push_back(static_cast<uint8_t>((v >> 24) & 0xFFu));
    buf.push_back(static_cast<uint8_t>((v >> 16) & 0xFFu));
    buf.push_back(static_cast<uint8_t>((v >> 8) & 0xFFu));
    buf.push_back(static_cast<uint8_t>(v & 0xFFu));
}

void append_cstr(std::vector<uint8_t>& buf, const std::string& s)
{
    buf.insert(buf.end(), s.begin(), s.end());
    buf.push_back(0);
}

uint16_t read_be16(const uint8_t* p)
{
    return static_cast<uint16_t>((static_cast<uint16_t>(p[0]) << 8) | p[1]);
}

uint32_t read_be32(const uint8_t* p)
{
    return (static_cast<uint32_t>(p[0]) << 24) |
           (static_cast<uint32_t>(p[1]) << 16) |
           (static_cast<uint32_t>(p[2]) << 8) |
           static_cast<uint32_t>(p[3]);
}

int32_t pg_type_oid(const std::string& type_name)
{
    if (type_name == "INT64") { return 20; }      // int8
    if (type_name == "DOUBLE") { return 701; }    // float8
    if (type_name == "VARCHAR") { return 1043; }  // varchar
    if (type_name == "BOOL") { return 16; }       // bool
    if (type_name == "BLOB") { return 17; }       // bytea
    if (type_name == "TIMESTAMP") { return 1114; }// timestamp
    if (type_name == "DATE") { return 1082; }     // date
    if (type_name == "JSON") { return 114; }      // json
    if (type_name == "NUMERIC") { return 1700; }  // numeric
    if (type_name == "UUID") { return 2950; }     // uuid
    return 25;                                    // text fallback
}

std::string to_upper_trimmed(std::string s)
{
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front())) != 0) {
        s.erase(s.begin());
    }
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back())) != 0) {
        s.pop_back();
    }
    while (!s.empty() && s.back() == ';') {
        s.pop_back();
        while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back())) != 0) {
            s.pop_back();
        }
    }
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) {
        return static_cast<char>(std::toupper(c));
    });
    return s;
}

std::string command_tag_for(const std::string& sql, int64_t affected)
{
    const std::string upper = to_upper_trimmed(sql);
    if (upper.rfind("INSERT", 0) == 0) {
        return "INSERT 0 " + std::to_string(std::max<int64_t>(0, affected));
    }
    if (upper.rfind("UPDATE", 0) == 0) {
        return "UPDATE " + std::to_string(std::max<int64_t>(0, affected));
    }
    if (upper.rfind("DELETE", 0) == 0) {
        return "DELETE " + std::to_string(std::max<int64_t>(0, affected));
    }
    if (upper.rfind("CREATE", 0) == 0) { return "CREATE TABLE"; }
    if (upper.rfind("DROP", 0) == 0) { return "DROP TABLE"; }
    if (upper.rfind("BEGIN", 0) == 0) { return "BEGIN"; }
    if (upper.rfind("COMMIT", 0) == 0) { return "COMMIT"; }
    if (upper.rfind("ROLLBACK", 0) == 0) { return "ROLLBACK"; }
    if (upper.rfind("SET", 0) == 0) { return "SET"; }
    return "OK";
}

#if !defined(_WIN32)
bool read_exact(int fd, uint8_t* dst, std::size_t n)
{
    std::size_t got = 0;
    while (got < n) {
        const ssize_t r = ::recv(fd, dst + got, n - got, 0);
        if (r <= 0) {
            return false;
        }
        got += static_cast<std::size_t>(r);
    }
    return true;
}

bool send_all(int fd, const uint8_t* src, std::size_t n)
{
    std::size_t sent = 0;
    while (sent < n) {
        const ssize_t w = ::send(fd, src + sent, n - sent, 0);
        if (w <= 0) {
            return false;
        }
        sent += static_cast<std::size_t>(w);
    }
    return true;
}

bool send_msg(int fd, char type, const std::vector<uint8_t>& body)
{
    std::vector<uint8_t> frame;
    frame.reserve(5 + body.size());
    frame.push_back(static_cast<uint8_t>(type));
    append_be32(frame, static_cast<uint32_t>(4 + body.size()));
    frame.insert(frame.end(), body.begin(), body.end());
    return send_all(fd, frame.data(), frame.size());
}

void send_ready(int fd, char status)
{
    std::vector<uint8_t> body{static_cast<uint8_t>(status)};
    (void)send_msg(fd, 'Z', body);
}

void send_param_status(int fd, const std::string& name, const std::string& value)
{
    std::vector<uint8_t> body;
    append_cstr(body, name);
    append_cstr(body, value);
    (void)send_msg(fd, 'S', body);
}

void send_error(int fd, const std::string& sqlstate, const std::string& message)
{
    std::vector<uint8_t> body;
    body.push_back('S');
    append_cstr(body, "ERROR");
    body.push_back('V');
    append_cstr(body, "ERROR");
    body.push_back('C');
    append_cstr(body, sqlstate);
    body.push_back('M');
    append_cstr(body, message);
    body.push_back(0);
    (void)send_msg(fd, 'E', body);
}

void send_command_complete(int fd, const std::string& tag)
{
    std::vector<uint8_t> body;
    append_cstr(body, tag);
    (void)send_msg(fd, 'C', body);
}

void send_row_description(int fd,
                          const std::vector<std::string>& cols,
                          const std::vector<std::string>& col_types)
{
    std::vector<uint8_t> body;
    append_be16(body, static_cast<uint16_t>(cols.size()));
    for (std::size_t i = 0; i < cols.size(); ++i) {
        append_cstr(body, cols[i]);
        append_be32(body, 0); // table oid
        append_be16(body, 0); // column attr
        const std::string t = i < col_types.size() ? col_types[i] : "VARCHAR";
        append_be32(body, static_cast<uint32_t>(pg_type_oid(t)));
        append_be16(body, 0xFFFFu); // typlen (-1)
        append_be32(body, 0xFFFFFFFFu); // typmod (-1)
        append_be16(body, 0); // text format
    }
    (void)send_msg(fd, 'T', body);
}

void send_data_row(int fd, const std::vector<RemoteCell>& row)
{
    std::vector<uint8_t> body;
    append_be16(body, static_cast<uint16_t>(row.size()));
    for (const auto& cell : row) {
        if (cell.is_null) {
            append_be32(body, 0xFFFFFFFFu); // NULL (-1)
        } else {
            append_be32(body, static_cast<uint32_t>(cell.text.size()));
            body.insert(body.end(), cell.text.begin(), cell.text.end());
        }
    }
    (void)send_msg(fd, 'D', body);
}

void send_single_row_result(int fd, const std::string& col_name, const std::string& value)
{
    send_row_description(fd, {col_name}, {"VARCHAR"});
    RemoteCell cell{};
    cell.type = "VARCHAR";
    cell.is_null = false;
    cell.text = value;
    send_data_row(fd, {cell});
    send_command_complete(fd, "SELECT 1");
}

bool handle_local_probe(int fd, const std::string& sql, const std::string& db_name, bool emit_row_desc)
{
    const std::string upper = to_upper_trimmed(sql);
    if (upper.rfind("SET ", 0) == 0) {
        send_command_complete(fd, "SET");
        return true;
    }
    if (upper == "SELECT VERSION()") {
        if (emit_row_desc) {
            send_row_description(fd, {"version"}, {"VARCHAR"});
        }
        send_data_row(fd, {RemoteCell{"VARCHAR", false, "PostgreSQL 15.0 (TinyDB)"}});
        send_command_complete(fd, "SELECT 1");
        return true;
    }
    if (upper == "SELECT CURRENT_DATABASE()") {
        if (emit_row_desc) {
            send_row_description(fd, {"current_database"}, {"VARCHAR"});
        }
        send_data_row(fd, {RemoteCell{"VARCHAR", false, db_name}});
        send_command_complete(fd, "SELECT 1");
        return true;
    }
    if (upper == "SELECT CURRENT_SCHEMA()") {
        if (emit_row_desc) {
            send_row_description(fd, {"current_schema"}, {"VARCHAR"});
        }
        send_data_row(fd, {RemoteCell{"VARCHAR", false, "public"}});
        send_command_complete(fd, "SELECT 1");
        return true;
    }
    if (upper.rfind("SHOW ", 0) == 0) {
        const std::string param = upper.substr(5);
        std::string val = "";
        if (param == "SERVER_VERSION") { val = "15.0 (TinyDB)"; }
        else if (param == "SERVER_VERSION_NUM") { val = "150000"; }
        else if (param == "TRANSACTION_ISOLATION" || param == "TRANSACTION ISOLATION LEVEL") { val = "serializable"; }
        else if (param == "STANDARD_CONFORMING_STRINGS") { val = "on"; }
        else if (param == "MAX_IDENTIFIER_LENGTH") { val = "63"; }
        else if (param == "SEARCH_PATH") { val = "public"; }
        if (!val.empty()) {
            if (emit_row_desc) {
                send_single_row_result(fd, param, val);
            } else {
                send_data_row(fd, {RemoteCell{"VARCHAR", false, val}});
                send_command_complete(fd, "SHOW");
            }
            return true;
        }
    }
    return false;
}

std::string read_cstr(const std::vector<uint8_t>& buf, std::size_t& pos)
{
    std::string out;
    while (pos < buf.size() && buf[pos] != 0) {
        out.push_back(static_cast<char>(buf[pos++]));
    }
    if (pos < buf.size()) {
        ++pos;
    }
    return out;
}

struct PreparedStmtState {
    std::string sql;
};

struct PortalState {
    std::string sql;
    std::vector<std::optional<std::string>> params;
};
#endif

} // namespace

PgProxy::PgProxy(PgProxyConfig config) : config_(std::move(config)) {}

PgProxy::~PgProxy()
{
    stop();
}

bool PgProxy::start(std::string* error_out)
{
#if defined(_WIN32)
    if (error_out != nullptr) {
        *error_out = "PG proxy is not implemented for this platform build";
    }
    return false;
#else
    if (running_.load()) {
        return true;
    }

    const int fd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        if (error_out != nullptr) {
            *error_out = "Failed to create TCP listen socket";
        }
        return false;
    }

    int opt = 1;
    (void)::setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(config_.listen_port);
    if (::inet_pton(AF_INET, config_.listen_host.c_str(), &addr.sin_addr) != 1) {
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    }

    if (::bind(fd, reinterpret_cast<const sockaddr*>(&addr), sizeof(addr)) != 0) {
        ::close(fd);
        if (error_out != nullptr) {
            *error_out = "Failed to bind PG proxy on " + config_.listen_host + ":" +
                         std::to_string(config_.listen_port);
        }
        return false;
    }

    if (::listen(fd, 32) != 0) {
        ::close(fd);
        if (error_out != nullptr) {
            *error_out = "Failed to listen on PG proxy socket";
        }
        return false;
    }

    sockaddr_in bound{};
    socklen_t bound_len = sizeof(bound);
    if (::getsockname(fd, reinterpret_cast<sockaddr*>(&bound), &bound_len) == 0) {
        bound_port_ = ntohs(bound.sin_port);
    } else {
        bound_port_ = config_.listen_port;
    }

    listen_fd_ = fd;
    running_.store(true);
    accept_thread_ = std::thread([this]() { accept_loop(); });
    return true;
#endif
}

void PgProxy::stop()
{
#if !defined(_WIN32)
    if (!running_.exchange(false)) {
        return;
    }
    if (listen_fd_ >= 0) {
        ::shutdown(listen_fd_, SHUT_RDWR);
        ::close(listen_fd_);
        listen_fd_ = -1;
    }
    if (accept_thread_.joinable()) {
        accept_thread_.join();
    }
#endif
}

void PgProxy::accept_loop()
{
#if !defined(_WIN32)
    while (running_.load()) {
        sockaddr_in client_addr{};
        socklen_t client_len = sizeof(client_addr);
        const int client_fd =
            ::accept(listen_fd_, reinterpret_cast<sockaddr*>(&client_addr), &client_len);
        if (client_fd < 0) {
            if (!running_.load()) {
                break;
            }
            continue;
        }
        std::thread([this, client_fd]() { handle_client(client_fd); }).detach();
    }
#endif
}

void PgProxy::handle_client(int client_fd)
{
#if !defined(_WIN32)
    RemoteClient remote(config_.remote_url, config_.bearer_token);
    std::string session_id;
    char tx_status = 'I';
    bool in_extended_error = false;
    std::map<std::string, PreparedStmtState> stmts;
    std::map<std::string, PortalState> portals;

    // 1. Startup phase (handles optional SSLRequest before StartupMessage)
    bool started = false;
    while (!started) {
        std::array<uint8_t, 8> hdr{};
        if (!read_exact(client_fd, hdr.data(), hdr.size())) {
            ::close(client_fd);
            return;
        }
        const uint32_t msg_len = read_be32(hdr.data());
        const uint32_t code = read_be32(hdr.data() + 4);
        if (code == kSslRequestCode && msg_len == 8) {
            const uint8_t no = 'N';
            if (!send_all(client_fd, &no, 1)) {
                ::close(client_fd);
                return;
            }
            continue;
        }
        if (code == kCancelRequestCode && msg_len == 16) {
            std::array<uint8_t, 8> rest{};
            (void)read_exact(client_fd, rest.data(), rest.size());
            ::close(client_fd);
            return;
        }
        if (code != kProtocolV3Code || msg_len < 8 || msg_len > 65536) {
            ::close(client_fd);
            return;
        }
        if (msg_len > 8) {
            std::vector<uint8_t> startup_body(msg_len - 8);
            if (!read_exact(client_fd, startup_body.data(), startup_body.size())) {
                ::close(client_fd);
                return;
            }
        }
        started = true;
    }

    // Reply AuthenticationOk, ParameterStatus, BackendKeyData, ReadyForQuery
    {
        std::vector<uint8_t> auth_ok{0, 0, 0, 0};
        (void)send_msg(client_fd, 'R', auth_ok);
        send_param_status(client_fd, "server_version", "15.0 (TinyDB)");
        send_param_status(client_fd, "client_encoding", "UTF8");
        send_param_status(client_fd, "standard_conforming_strings", "on");
        send_param_status(client_fd, "DateStyle", "ISO, MDY");
        std::vector<uint8_t> bkd;
        append_be32(bkd, 1);
        append_be32(bkd, 42);
        (void)send_msg(client_fd, 'K', bkd);
        send_ready(client_fd, tx_status);
    }

    auto update_tx_status = [&](const std::string& sql, bool ok) {
        const std::string u = to_upper_trimmed(sql);
        if (u.rfind("BEGIN", 0) == 0 && ok) {
            tx_status = 'T';
        } else if ((u.rfind("COMMIT", 0) == 0 || u.rfind("ROLLBACK", 0) == 0) && ok) {
            tx_status = 'I';
        } else if (!ok && tx_status == 'T') {
            tx_status = 'E';
        }
    };

    // 2. Message loop
    while (true) {
        std::array<uint8_t, 5> hdr{};
        if (!read_exact(client_fd, hdr.data(), hdr.size())) {
            break;
        }
        const char msg_type = static_cast<char>(hdr[0]);
        const uint32_t msg_len = read_be32(hdr.data() + 1);
        if (msg_len < 4 || msg_len > 16u * 1024u * 1024u) {
            break;
        }
        std::vector<uint8_t> body(msg_len - 4);
        if (!body.empty() && !read_exact(client_fd, body.data(), body.size())) {
            break;
        }

        if (msg_type == 'X') {
            break;
        }

        if (msg_type == 'S') {
            in_extended_error = false;
            send_ready(client_fd, tx_status);
            continue;
        }

        if (in_extended_error) {
            continue;
        }

        if (msg_type == 'Q') {
            std::size_t pos = 0;
            const std::string sql = read_cstr(body, pos);
            if (to_upper_trimmed(sql).empty()) {
                (void)send_msg(client_fd, 'I', {});
                send_ready(client_fd, tx_status);
                continue;
            }
            if (handle_local_probe(client_fd, sql, config_.db_name, true)) {
                send_ready(client_fd, tx_status);
                continue;
            }
            const auto res = remote.query(config_.db_name, sql, {}, session_id);
            if (!res.session_id.empty()) {
                session_id = res.session_id;
            }
            if (!res.ok) {
                update_tx_status(sql, false);
                send_error(client_fd, "42000", res.error.empty() ? "Query failed" : res.error);
            } else if (res.kind == "result_set") {
                update_tx_status(sql, true);
                send_row_description(client_fd, res.columns, res.column_types);
                for (const auto& row : res.cells) {
                    send_data_row(client_fd, row);
                }
                send_command_complete(client_fd, "SELECT " + std::to_string(res.cells.size()));
            } else {
                update_tx_status(sql, true);
                send_command_complete(client_fd, command_tag_for(sql, res.affected_rows));
            }
            send_ready(client_fd, tx_status);
        } else if (msg_type == 'P') {
            std::size_t pos = 0;
            const std::string name = read_cstr(body, pos);
            const std::string sql = read_cstr(body, pos);
            stmts[name] = PreparedStmtState{sql};
            (void)send_msg(client_fd, '1', {}); // ParseComplete
        } else if (msg_type == 'B') {
            std::size_t pos = 0;
            const std::string portal_name = read_cstr(body, pos);
            const std::string stmt_name = read_cstr(body, pos);
            const auto it = stmts.find(stmt_name);
            if (it == stmts.end()) {
                send_error(client_fd, "26000", "Prepared statement not found: " + stmt_name);
                in_extended_error = true;
                continue;
            }
            std::vector<std::optional<std::string>> params;
            if (pos + 2 <= body.size()) {
                const uint16_t num_fmt = read_be16(body.data() + pos);
                pos += 2 + static_cast<std::size_t>(num_fmt) * 2;
            }
            if (pos + 2 <= body.size()) {
                const uint16_t num_params = read_be16(body.data() + pos);
                pos += 2;
                for (uint16_t i = 0; i < num_params && pos + 4 <= body.size(); ++i) {
                    const int32_t plen = static_cast<int32_t>(read_be32(body.data() + pos));
                    pos += 4;
                    if (plen < 0) {
                        params.push_back(std::nullopt);
                    } else if (pos + static_cast<std::size_t>(plen) <= body.size()) {
                        params.emplace_back(
                            std::string(reinterpret_cast<const char*>(body.data() + pos),
                                        static_cast<std::size_t>(plen)));
                        pos += static_cast<std::size_t>(plen);
                    }
                }
            }
            portals[portal_name] = PortalState{it->second.sql, std::move(params)};
            (void)send_msg(client_fd, '2', {}); // BindComplete
        } else if (msg_type == 'D') {
            if (body.empty()) {
                continue;
            }
            const char kind = static_cast<char>(body[0]);
            (void)kind;
            (void)send_msg(client_fd, 'n', {}); // NoData (RowDescription sent on Execute)
        } else if (msg_type == 'E') {
            std::size_t pos = 0;
            const std::string portal_name = read_cstr(body, pos);
            const auto it = portals.find(portal_name);
            if (it == portals.end()) {
                send_error(client_fd, "34000", "Portal not found: " + portal_name);
                in_extended_error = true;
                continue;
            }
            const std::string& sql = it->second.sql;
            if (handle_local_probe(client_fd, sql, config_.db_name, true)) {
                continue;
            }
            const auto res = remote.query(config_.db_name, sql, it->second.params, session_id);
            if (!res.session_id.empty()) {
                session_id = res.session_id;
            }
            if (!res.ok) {
                update_tx_status(sql, false);
                send_error(client_fd, "42000", res.error.empty() ? "Query failed" : res.error);
                in_extended_error = true;
            } else if (res.kind == "result_set") {
                update_tx_status(sql, true);
                send_row_description(client_fd, res.columns, res.column_types);
                for (const auto& row : res.cells) {
                    send_data_row(client_fd, row);
                }
                send_command_complete(client_fd, "SELECT " + std::to_string(res.cells.size()));
            } else {
                update_tx_status(sql, true);
                send_command_complete(client_fd, command_tag_for(sql, res.affected_rows));
            }
        } else if (msg_type == 'C') {
            if (!body.empty()) {
                const char kind = static_cast<char>(body[0]);
                std::size_t pos = 1;
                const std::string name = read_cstr(body, pos);
                if (kind == 'S') { stmts.erase(name); }
                else if (kind == 'P') { portals.erase(name); }
            }
            (void)send_msg(client_fd, '3', {}); // CloseComplete
        } else if (msg_type == 'H') {
            // Flush: responses are already sent immediately.
        }
    }

    if (!session_id.empty()) {
        (void)remote.close_session(session_id);
    }
    ::close(client_fd);
#else
    (void)client_fd;
#endif
}

} // namespace tinydb::cli
