#include <gtest/gtest.h>

#include "tdb/version.hpp"

TEST(Version, IsDefined)
{
    EXPECT_EQ(tdb::version(), "0.1.0");
}
