package io.tdb.nativebridge;

/**
 * Runtime exception raised when native TDB operations fail at the FFM boundary.
 */
public final class TdbNativeException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    private final int errorCode;

    public TdbNativeException(int errorCode, String message) {
        super(message);
        this.errorCode = errorCode;
    }

    public TdbNativeException(String message, Throwable cause) {
        super(message, cause);
        this.errorCode = -1;
    }

    public int errorCode() {
        return errorCode;
    }
}
