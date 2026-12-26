"""PEP 249 (DB-API 2.0) exception hierarchy for tinydb-client."""


class Error(Exception):
    """Base class for all database exceptions."""


class Warning(Exception):
    """Exception raised for important warnings."""


class InterfaceError(Error):
    """Exception raised for errors related to the database interface."""


class DatabaseError(Error):
    """Exception raised for errors related to the database."""


class DataError(DatabaseError):
    """Exception raised for errors due to problems with the processed data."""


class OperationalError(DatabaseError):
    """Exception raised for operational errors (auth, connectivity, disconnects)."""


class IntegrityError(DatabaseError):
    """Exception raised when relational integrity is affected."""


class InternalError(DatabaseError):
    """Exception raised when the database encounters an internal error."""


class ProgrammingError(DatabaseError):
    """Exception raised for programming errors (SQL syntax, closed cursor)."""


class NotSupportedError(DatabaseError):
    """Exception raised when an unsupported method or API is used."""
