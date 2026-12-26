#pragma once

#include "tinydb/cli/remote_client.hpp"

#include <atomic>
#include <cstdint>
#include <string>
#include <thread>

namespace tinydb::cli {

struct PgProxyConfig {
    std::string listen_host{"127.0.0.1"};
    uint16_t listen_port{5433};
    std::string db_name;
    std::string remote_url;
    std::string bearer_token;
};

class PgProxy {
public:
    explicit PgProxy(PgProxyConfig config);
    ~PgProxy();

    PgProxy(const PgProxy&) = delete;
    PgProxy& operator=(const PgProxy&) = delete;

    bool start(std::string* error_out = nullptr);
    void stop();

    [[nodiscard]] bool is_running() const { return running_.load(); }
    [[nodiscard]] uint16_t bound_port() const { return bound_port_; }
    [[nodiscard]] const PgProxyConfig& config() const { return config_; }

private:
    void accept_loop();
    void handle_client(int client_fd);

    PgProxyConfig config_;
    int listen_fd_{-1};
    uint16_t bound_port_{0};
    std::atomic<bool> running_{false};
    std::thread accept_thread_;
};

} // namespace tinydb::cli
