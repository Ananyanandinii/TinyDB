#include <gtest/gtest.h>

#include "tinydb/cli/pg_proxy.hpp"
#include "tinydb/cli/remote_client.hpp"

#include <array>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#if !defined(_WIN32)
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace {

#if !defined(_WIN32)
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

uint32_t read_be32(const uint8_t* p)
{
    return (static_cast<uint32_t>(p[0]) << 24) |
           (static_cast<uint32_t>(p[1]) << 16) |
           (static_cast<uint32_t>(p[2]) << 8) |
           static_cast<uint32_t>(p[3]);
}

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

class MockHttpServer {
public:
    MockHttpServer() = default;
    ~MockHttpServer() { stop(); }

    bool start()
    {
        fd_ = ::socket(AF_INET, SOCK_STREAM, 0);
        if (fd_ < 0) { return false; }
        int opt = 1;
        (void)::setsockopt(fd_, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = 0;
        if (::bind(fd_, reinterpret_cast<const sockaddr*>(&addr), sizeof(addr)) != 0) {
            return false;
        }
        if (::listen(fd_, 16) != 0) {
            return false;
        }
        socklen_t len = sizeof(addr);
        (void)::getsockname(fd_, reinterpret_cast<sockaddr*>(&addr), &len);
        port_ = ntohs(addr.sin_port);
        running_.store(true);
        thread_ = std::thread([this]() { serve(); });
        return true;
    }

    void stop()
    {
        if (!running_.exchange(false)) { return; }
        if (fd_ >= 0) {
            ::shutdown(fd_, SHUT_RDWR);
            ::close(fd_);
            fd_ = -1;
        }
        if (thread_.joinable()) {
            thread_.join();
        }
    }

    [[nodiscard]] std::string url() const
    {
        return "http://127.0.0.1:" + std::to_string(port_);
    }

    std::atomic<int> close_calls{0};
    std::mutex mu;
    std::string last_auth;
    std::string last_body;

private:
    void serve()
    {
        while (running_.load()) {
            const int cfd = ::accept(fd_, nullptr, nullptr);
            if (cfd < 0) {
                break;
            }
            std::string req;
            std::array<char, 4096> buf{};
            std::size_t content_len = 0;
            std::size_t header_end = std::string::npos;
            while (true) {
                const ssize_t n = ::recv(cfd, buf.data(), buf.size(), 0);
                if (n <= 0) { break; }
                req.append(buf.data(), static_cast<std::size_t>(n));
                if (header_end == std::string::npos) {
                    header_end = req.find("\r\n\r\n");
                    if (header_end != std::string::npos) {
                        const auto cl_pos = req.find("Content-Length:");
                        if (cl_pos != std::string::npos) {
                            content_len = static_cast<std::size_t>(
                                std::stoul(req.substr(cl_pos + 15)));
                        }
                    }
                }
                if (header_end != std::string::npos &&
                    req.size() >= header_end + 4 + content_len) {
                    break;
                }
            }
            if (header_end != std::string::npos) {
                const std::string headers = req.substr(0, header_end);
                const std::string body = req.substr(header_end + 4);
                {
                    std::lock_guard<std::mutex> lock(mu);
                    last_body = body;
                    const auto a_pos = headers.find("Authorization:");
                    if (a_pos != std::string::npos) {
                        const auto eol = headers.find("\r\n", a_pos);
                        last_auth = headers.substr(a_pos, eol - a_pos);
                    }
                }
                std::string resp_body;
                std::string status_line = "200 OK";
                if (headers.find("GET /api/v1/health") != std::string::npos) {
                    resp_body = R"({"ok":true,"uid":"u123456","dbScope":"app.db","role":"editor"})";
                } else if (headers.find("POST /api/v1/query") != std::string::npos) {
                    if (body.find("BAD_SQL") != std::string::npos) {
                        status_line = "400 Bad Request";
                        resp_body = R"({"ok":false,"sessionId":"sess-1","kind":"error","error":"Syntax error"})";
                    } else {
                        resp_body = R"({"ok":true,"sessionId":"sess-1","kind":"result_set","columns":["id","name"],"columnTypes":["INT64","VARCHAR"],"rows":[[1,"Alice"]],"cells":[[{"type":"INT64","value":1},{"type":"VARCHAR","value":"Alice"}]],"affectedRows":0,"usedIndex":true,"elapsedMs":0.5})";
                    }
                } else if (headers.find("POST /api/v1/session/close") != std::string::npos) {
                    close_calls.fetch_add(1);
                    resp_body = R"({"ok":true,"closed":true})";
                } else {
                    status_line = "404 Not Found";
                    resp_body = R"({"ok":false,"error":"Not found"})";
                }
                const std::string http_resp =
                    "HTTP/1.1 " + status_line + "\r\n"
                    "Content-Type: application/json\r\n"
                    "Content-Length: " + std::to_string(resp_body.size()) + "\r\n"
                    "Connection: close\r\n\r\n" + resp_body;
                (void)send_all(cfd, reinterpret_cast<const uint8_t*>(http_resp.data()),
                               http_resp.size());
            }
            ::close(cfd);
        }
    }

    int fd_{-1};
    uint16_t port_{0};
    std::atomic<bool> running_{false};
    std::thread thread_;
};

TEST(RemoteCliTest, Phase95RemoteClientAndPgProxyRoundTrip)
{
    MockHttpServer mock;
    ASSERT_TRUE(mock.start());

    const std::string fake_token = "tdb_pat_0123456789abcdef0123456789abcdef0123456789abcdef";

    // 1. Credentials save/load round-trip
    const auto cred_path =
        std::filesystem::temp_directory_path() / "tinydb_test_credentials.json";
    std::string err;
    ASSERT_TRUE(tinydb::cli::save_credentials({mock.url(), fake_token}, cred_path, &err)) << err;
    const auto loaded = tinydb::cli::load_credentials(cred_path);
    ASSERT_TRUE(loaded.has_value());
    EXPECT_EQ(loaded->url, mock.url());
    EXPECT_EQ(loaded->token, fake_token);
    std::filesystem::remove(cred_path);

    // 2. RemoteClient health + query + sessionId + error handling
    tinydb::cli::RemoteClient client(mock.url(), fake_token);
    const auto h = client.health();
    ASSERT_TRUE(h.ok) << h.error;
    EXPECT_EQ(h.db_scope, "app.db");
    EXPECT_EQ(h.role, "editor");

    const auto q = client.query("app.db", "SELECT id, name FROM users");
    ASSERT_TRUE(q.ok) << q.error;
    EXPECT_EQ(q.session_id, "sess-1");
    ASSERT_EQ(q.columns.size(), 2u);
    ASSERT_EQ(q.cells.size(), 1u);
    EXPECT_EQ(q.cells[0][0].text, "1");
    EXPECT_EQ(q.cells[0][1].text, "Alice");
    {
        std::lock_guard<std::mutex> lock(mock.mu);
        EXPECT_NE(mock.last_auth.find("Bearer " + fake_token), std::string::npos);
    }

    const auto q_err = client.query("app.db", "BAD_SQL", {}, q.session_id);
    EXPECT_FALSE(q_err.ok);
    EXPECT_EQ(q_err.error, "Syntax error");
    EXPECT_TRUE(client.close_session(q.session_id));
    EXPECT_EQ(mock.close_calls.load(), 1);

    // 3. PgProxy raw PG v3 Startup + SimpleQuery ('Q') + Terminate ('X')
    tinydb::cli::PgProxyConfig pcfg{};
    pcfg.listen_host = "127.0.0.1";
    pcfg.listen_port = 0; // ephemeral
    pcfg.db_name = "app.db";
    pcfg.remote_url = mock.url();
    pcfg.bearer_token = fake_token;
    tinydb::cli::PgProxy proxy(pcfg);
    ASSERT_TRUE(proxy.start(&err)) << err;
    ASSERT_GT(proxy.bound_port(), 0);

    const int sock = ::socket(AF_INET, SOCK_STREAM, 0);
    ASSERT_GE(sock, 0);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(proxy.bound_port());
    ASSERT_EQ(::inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr), 1);
    ASSERT_EQ(::connect(sock, reinterpret_cast<const sockaddr*>(&addr), sizeof(addr)), 0);

    // Send StartupMessage (v3.0)
    std::vector<uint8_t> startup_body;
    append_be32(startup_body, 196608u);
    append_cstr(startup_body, "user");
    append_cstr(startup_body, "tdb");
    append_cstr(startup_body, "database");
    append_cstr(startup_body, "app.db");
    startup_body.push_back(0);
    std::vector<uint8_t> startup_msg;
    append_be32(startup_msg, static_cast<uint32_t>(4 + startup_body.size()));
    startup_msg.insert(startup_msg.end(), startup_body.begin(), startup_body.end());
    ASSERT_TRUE(send_all(sock, startup_msg.data(), startup_msg.size()));

    auto recv_msg = [&](char& type, std::vector<uint8_t>& payload) -> bool {
        std::array<uint8_t, 5> hdr{};
        if (!read_exact(sock, hdr.data(), hdr.size())) { return false; }
        type = static_cast<char>(hdr[0]);
        const uint32_t len = read_be32(hdr.data() + 1);
        if (len < 4) { return false; }
        payload.resize(len - 4);
        return payload.empty() || read_exact(sock, payload.data(), payload.size());
    };

    char mtype = 0;
    std::vector<uint8_t> payload;
    bool got_ready = false;
    while (recv_msg(mtype, payload)) {
        if (mtype == 'Z') { got_ready = true; break; }
    }
    ASSERT_TRUE(got_ready);

    // Send SimpleQuery 'Q'
    std::vector<uint8_t> qbody;
    append_cstr(qbody, "SELECT id, name FROM users");
    std::vector<uint8_t> qmsg{'Q'};
    append_be32(qmsg, static_cast<uint32_t>(4 + qbody.size()));
    qmsg.insert(qmsg.end(), qbody.begin(), qbody.end());
    ASSERT_TRUE(send_all(sock, qmsg.data(), qmsg.size()));

    bool got_row_desc = false;
    bool got_data_row = false;
    bool got_cmd_complete = false;
    while (recv_msg(mtype, payload)) {
        if (mtype == 'T') { got_row_desc = true; }
        if (mtype == 'D') { got_data_row = true; }
        if (mtype == 'C') { got_cmd_complete = true; }
        if (mtype == 'Z') { break; }
    }
    EXPECT_TRUE(got_row_desc);
    EXPECT_TRUE(got_data_row);
    EXPECT_TRUE(got_cmd_complete);

    // Send Terminate 'X'
    std::vector<uint8_t> xmsg{'X', 0, 0, 0, 4};
    (void)send_all(sock, xmsg.data(), xmsg.size());
    ::close(sock);

    // Give detached handler thread a moment to close remote session
    for (int i = 0; i < 40 && mock.close_calls.load() < 2; ++i) {
        std::this_thread::sleep_for(std::chrono::milliseconds(25));
    }
    EXPECT_GE(mock.close_calls.load(), 2);

    proxy.stop();
    mock.stop();
}
#endif

} // namespace
