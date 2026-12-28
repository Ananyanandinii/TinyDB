cmake_minimum_required(VERSION 3.24)

project(TDB VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 23)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

include(CTest)
include(GNUInstallDirs)

option(TDB_ENABLE_SANITIZERS "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
option(TDB_BUILD_BENCHMARKS "Build TDB benchmarks" ON)
option(TDB_BUILD_EXAMPLES "Build TDB examples" ON)

add_library(tdb_core STATIC
    src/common/auth.cpp
    src/common/crypto.cpp
    src/common/serializer.cpp
    src/common/types.cpp
    src/database.cpp
    src/index/bplus_tree.cpp
    src/index/fts_index.cpp
    src/query/catalog.cpp
    src/query/executor.cpp
    src/query/lexer.cpp
    src/query/optimizer.cpp
    src/query/parser.cpp
    src/query/statistics.cpp
    src/query/vectorized.cpp
    src/server/wire_server.cpp
    src/storage/arc_replacer.cpp
    src/storage/buffer_pool.cpp
    src/storage/deserializer.cpp
    src/storage/disk_manager.cpp
    src/storage/serializer.cpp
    src/storage/slotted_page.cpp
    src/transaction/lock_manager.cpp
    src/transaction/mvcc.cpp
    src/transaction/transaction_manager.cpp
    src/transaction/wal_manager.cpp
    src/version.cpp
)
add_library(tdb::core ALIAS tdb_core)
add_library(tdb::tdb ALIAS tdb_core)

target_compile_features(tdb_core PUBLIC cxx_std_23)
set_target_properties(tdb_core PROPERTIES POSITION_INDEPENDENT_CODE ON)
target_include_directories(tdb_core
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
        $<INSTALL_INTERFACE:include>
)

function(tdb_enable_warnings target)
    if(MSVC)
        target_compile_options(${target} PRIVATE /W4 /permissive-)
    else()
        target_compile_options(${target} PRIVATE
            -Wall
            -Wextra
            -Wpedantic
            -Wconversion
            -Wshadow
        )
    endif()
endfunction()

function(tdb_enable_sanitizers target)
    if(NOT TDB_ENABLE_SANITIZERS)
        return()
    endif()

    if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU")
        target_compile_options(${target} PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
        target_link_options(${target} PRIVATE -fsanitize=address,undefined)
    else()
        message(WARNING "TDB_ENABLE_SANITIZERS is not supported by ${CMAKE_CXX_COMPILER_ID}")
    endif()
endfunction()

tdb_enable_warnings(tdb_core)
tdb_enable_sanitizers(tdb_core)

add_library(tdb_shared SHARED src/c_api.cpp)
target_link_libraries(tdb_shared PRIVATE tdb_core)
target_compile_definitions(tdb_shared PRIVATE TDB_SHARED_EXPORTS)
set_target_properties(tdb_shared PROPERTIES OUTPUT_NAME "tdb")
tdb_enable_warnings(tdb_shared)
tdb_enable_sanitizers(tdb_shared)

add_executable(tdb
    main.cpp
    src/cli/pg_proxy.cpp
    src/cli/remote_client.cpp
)
target_link_libraries(tdb PRIVATE tdb_core)
tdb_enable_warnings(tdb)
tdb_enable_sanitizers(tdb)

install(TARGETS tdb RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(FILES docs/tdb.1 DESTINATION ${CMAKE_INSTALL_MANDIR}/man1)

if(TDB_BUILD_BENCHMARKS)
    add_executable(tdb_bench benchmarks/bench_main.cpp)
    target_link_libraries(tdb_bench PRIVATE tdb_core)
    tdb_enable_warnings(tdb_bench)
    tdb_enable_sanitizers(tdb_bench)
endif()

if(TDB_BUILD_EXAMPLES)
    add_executable(tdb_quickstart examples/quickstart.cpp)
    target_link_libraries(tdb_quickstart PRIVATE tdb_core)
    tdb_enable_warnings(tdb_quickstart)
    tdb_enable_sanitizers(tdb_quickstart)
endif()

if(BUILD_TESTING)
    include(FetchContent)

    FetchContent_Declare(
        googletest
        GIT_REPOSITORY https://github.com/google/googletest.git
        GIT_TAG v1.15.2
        GIT_SHALLOW TRUE
    )
    set(gtest_force_shared_crt ON CACHE BOOL "" FORCE)
    FetchContent_MakeAvailable(googletest)

    add_subdirectory(tests)
endif()
