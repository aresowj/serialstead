import Foundation
import Capacitor
import SQLite3
import CoreFoundation

private let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

private struct BridgeError: Error {
    let code: String
    let message: String
}

@objc(LibrarySQLitePlugin)
public class LibrarySQLitePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LibrarySQLitePlugin"
    public let jsName = "LibrarySQLite"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "execute", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "query", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "batch", returnType: CAPPluginReturnPromise),
    ]

    /// All SQLite work is serialized on this queue; the handle never leaves it.
    private let dbQueue = DispatchQueue(label: "app.serialstead.sqlite", qos: .userInitiated)
    private var db: OpaquePointer?
    private var currentPath: String?

    // MARK: - Plugin methods

    @objc func open(_ call: CAPPluginCall) {
        let rawName = call.getString("name") ?? "library"
        dbQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                let path = try self.databasePath(for: rawName)
                if self.db != nil && self.currentPath == path {
                    call.resolve(["path": path])
                    return
                }
                if let existing = self.db {
                    sqlite3_close_v2(existing)
                    self.db = nil
                    self.currentPath = nil
                }
                var handle: OpaquePointer?
                let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
                let rc = sqlite3_open_v2(path, &handle, flags, nil)
                guard rc == SQLITE_OK, let opened = handle else {
                    let message: String
                    if let handle = handle {
                        message = String(cString: sqlite3_errmsg(handle))
                        sqlite3_close_v2(handle)
                    } else {
                        message = "Could not open database"
                    }
                    throw BridgeError(code: "open_failed", message: message)
                }
                self.db = opened
                self.currentPath = path
                sqlite3_busy_timeout(opened, 5000)
                _ = try self.executeSync(sql: "PRAGMA foreign_keys = ON", values: [])
                _ = try self.executeSync(sql: "PRAGMA journal_mode = WAL", values: [])
                call.resolve(["path": path])
            } catch let error as BridgeError {
                call.reject(error.message, error.code)
            } catch {
                call.reject(error.localizedDescription, "open_failed")
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        dbQueue.async { [weak self] in
            guard let self = self else { return }
            if let handle = self.db {
                let rc = sqlite3_close_v2(handle)
                self.db = nil
                self.currentPath = nil
                if rc != SQLITE_OK {
                    call.reject("Could not close database", "close_failed")
                    return
                }
            }
            self.db = nil
            self.currentPath = nil
            call.resolve(["ok": true])
        }
    }

    @objc func execute(_ call: CAPPluginCall) {
        let sql = call.getString("sql") ?? ""
        let values: [Any] = (call.getArray("values") ?? []).map { $0 as Any }
        dbQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                let result = try self.executeSync(sql: sql, values: values)
                call.resolve([
                    "changes": result.changes,
                    "lastInsertId": result.lastInsertId,
                ])
            } catch let error as BridgeError {
                call.reject(error.message, error.code)
            } catch {
                call.reject(error.localizedDescription, "sql_error")
            }
        }
    }

    @objc func query(_ call: CAPPluginCall) {
        let sql = call.getString("sql") ?? ""
        let values: [Any] = (call.getArray("values") ?? []).map { $0 as Any }
        dbQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                let rows = try self.querySync(sql: sql, values: values)
                call.resolve(["rows": rows])
            } catch let error as BridgeError {
                call.reject(error.message, error.code)
            } catch {
                call.reject(error.localizedDescription, "sql_error")
            }
        }
    }

    @objc func batch(_ call: CAPPluginCall) {
        let rawStatements = call.getArray("statements") ?? []
        var statements: [(sql: String, values: [Any])] = []
        for (index, entry) in rawStatements.enumerated() {
            let dict: [String: Any]
            if let typed = entry as? [String: Any] {
                dict = typed
            } else if let js = entry as? JSObject {
                dict = js.mapValues { $0 as Any }
            } else {
                call.reject("statement \(index) must be an object", "bad_request")
                return
            }
            guard let sql = dict["sql"] as? String else {
                call.reject("statement \(index) is missing sql", "bad_request")
                return
            }
            let values: [Any]
            if let arr = dict["values"] as? [Any] {
                values = arr
            } else if let js = dict["values"] as? JSArray {
                values = js.map { $0 as Any }
            } else {
                values = []
            }
            statements.append((sql: sql, values: values))
        }
        dbQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                _ = try self.executeSync(sql: "BEGIN IMMEDIATE TRANSACTION", values: [])
                var results: [[String: Any]] = []
                do {
                    for statement in statements {
                        let result = try self.executeSync(sql: statement.sql, values: statement.values)
                        results.append([
                            "changes": result.changes,
                            "lastInsertId": result.lastInsertId,
                        ])
                    }
                    _ = try self.executeSync(sql: "COMMIT", values: [])
                } catch {
                    _ = try? self.executeSync(sql: "ROLLBACK", values: [])
                    throw error
                }
                call.resolve(["results": results])
            } catch let error as BridgeError {
                call.reject(error.message, error.code)
            } catch {
                call.reject(error.localizedDescription, "sql_error")
            }
        }
    }

    // MARK: - Paths

    private func databasePath(for rawName: String) throws -> String {
        let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = trimmed.isEmpty ? "library" : trimmed
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
        guard !base.contains(".."), base.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
            throw BridgeError(
                code: "bad_name",
                message: "Database name may only contain letters, digits, '.', '_' and '-'"
            )
        }
        let filename = base.hasSuffix(".sqlite3") ? base : "\(base).sqlite3"
        let fm = FileManager.default
        guard let support = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw BridgeError(code: "io_error", message: "Application Support directory is unavailable")
        }
        let directory = support.appendingPathComponent("Serialstead", isDirectory: true)
        do {
            try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: nil)
        } catch {
            throw BridgeError(code: "io_error", message: error.localizedDescription)
        }
        return directory.appendingPathComponent(filename).path
    }

    // MARK: - SQLite helpers (call only on dbQueue)

    private func requireDatabase() throws -> OpaquePointer {
        guard let handle = db else {
            throw BridgeError(code: "not_open", message: "Database is not open")
        }
        return handle
    }

    private func lastErrorMessage() -> String {
        guard let handle = db else { return "Database is not open" }
        return String(cString: sqlite3_errmsg(handle))
    }

    private func executeSync(sql: String, values: [Any]) throws -> (changes: Int64, lastInsertId: Int64) {
        guard !sql.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw BridgeError(code: "bad_sql", message: "SQL must not be empty")
        }
        let handle = try requireDatabase()
        var statement: OpaquePointer?
        let rc = sqlite3_prepare_v2(handle, sql, -1, &statement, nil)
        guard rc == SQLITE_OK, let stmt = statement else {
            throw BridgeError(code: "sql_error", message: lastErrorMessage())
        }
        defer { sqlite3_finalize(stmt) }
        try bindValues(stmt: stmt, values: values)
        var step = sqlite3_step(stmt)
        while step == SQLITE_ROW {
            step = sqlite3_step(stmt)
        }
        guard step == SQLITE_DONE else {
            throw BridgeError(code: "sql_error", message: lastErrorMessage())
        }
        return (
            changes: Int64(sqlite3_changes(handle)),
            lastInsertId: Int64(sqlite3_last_insert_rowid(handle))
        )
    }

    private func querySync(sql: String, values: [Any]) throws -> [[String: Any]] {
        guard !sql.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw BridgeError(code: "bad_sql", message: "SQL must not be empty")
        }
        let handle = try requireDatabase()
        var statement: OpaquePointer?
        let rc = sqlite3_prepare_v2(handle, sql, -1, &statement, nil)
        guard rc == SQLITE_OK, let stmt = statement else {
            throw BridgeError(code: "sql_error", message: lastErrorMessage())
        }
        defer { sqlite3_finalize(stmt) }
        try bindValues(stmt: stmt, values: values)
        var rows: [[String: Any]] = []
        let columnCount = sqlite3_column_count(stmt)
        while true {
            let step = sqlite3_step(stmt)
            if step == SQLITE_ROW {
                var row: [String: Any] = [:]
                var index: Int32 = 0
                while index < columnCount {
                    if let rawName = sqlite3_column_name(stmt, index) {
                        row[String(cString: rawName)] = columnValue(stmt: stmt, index: index)
                    } else {
                        row["column_\(index)"] = columnValue(stmt: stmt, index: index)
                    }
                    index += 1
                }
                rows.append(row)
            } else if step == SQLITE_DONE {
                break
            } else {
                throw BridgeError(code: "sql_error", message: lastErrorMessage())
            }
        }
        return rows
    }

    private func columnValue(stmt: OpaquePointer, index: Int32) -> Any {
        switch sqlite3_column_type(stmt, index) {
        case SQLITE_INTEGER:
            return NSNumber(value: sqlite3_column_int64(stmt, index))
        case SQLITE_FLOAT:
            return NSNumber(value: sqlite3_column_double(stmt, index))
        case SQLITE_TEXT:
            if let pointer = sqlite3_column_text(stmt, index) {
                let bytes = Int(sqlite3_column_bytes(stmt, index))
                let data = Data(bytes: pointer, count: bytes)
                return String(data: data, encoding: .utf8) ?? String(cString: pointer)
            }
            return ""
        case SQLITE_BLOB:
            let bytes = Int(sqlite3_column_bytes(stmt, index))
            if let pointer = sqlite3_column_blob(stmt, index), bytes > 0 {
                // JSON has no byte type; blobs round-trip as base64 strings.
                return Data(bytes: pointer, count: bytes).base64EncodedString()
            }
            return ""
        default:
            return NSNull()
        }
    }

    private func isBooleanNumber(_ number: NSNumber) -> Bool {
        return CFGetTypeID(number) == CFBooleanGetTypeID()
    }

    private func bindValues(stmt: OpaquePointer, values: [Any]) throws {
        let expected = Int(sqlite3_bind_parameter_count(stmt))
        if values.count > expected {
            throw BridgeError(
                code: "bad_values",
                message: "Too many bind values (\(values.count) for \(expected) placeholders)"
            )
        }
        for (offset, raw) in values.enumerated() {
            let index = Int32(offset + 1)
            let rc: Int32
            if raw is NSNull {
                rc = sqlite3_bind_null(stmt, index)
            } else if let text = raw as? String {
                rc = sqlite3_bind_text(stmt, index, text, -1, sqliteTransient)
            } else if let data = raw as? Data {
                rc = data.withUnsafeBytes { buffer -> Int32 in
                    sqlite3_bind_blob(stmt, index, buffer.baseAddress, Int32(data.count), sqliteTransient)
                }
            } else if let number = raw as? NSNumber {
                if isBooleanNumber(number) {
                    throw BridgeError(
                        code: "unsupported_value",
                        message: "Boolean bind values are not supported; pass 0 or 1"
                    )
                }
                let objCType = String(cString: number.objCType)
                if objCType == "f" || objCType == "d" {
                    rc = sqlite3_bind_double(stmt, index, number.doubleValue)
                } else {
                    rc = sqlite3_bind_int64(stmt, index, number.int64Value)
                }
            } else if let array = raw as? [Any] {
                let bytes = try blobBytes(from: array)
                rc = bytes.withUnsafeBytes { buffer -> Int32 in
                    sqlite3_bind_blob(stmt, index, buffer.baseAddress, Int32(bytes.count), sqliteTransient)
                }
            } else if let array = raw as? JSArray {
                let bytes = try blobBytes(from: array.map { $0 as Any })
                rc = bytes.withUnsafeBytes { buffer -> Int32 in
                    sqlite3_bind_blob(stmt, index, buffer.baseAddress, Int32(bytes.count), sqliteTransient)
                }
            } else {
                throw BridgeError(code: "unsupported_value", message: "Unsupported bind value type")
            }
            if rc != SQLITE_OK {
                throw BridgeError(code: "bind_failed", message: lastErrorMessage())
            }
        }
    }

    private func blobBytes(from array: [Any]) throws -> [UInt8] {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(array.count)
        for item in array {
            guard let number = item as? NSNumber, !isBooleanNumber(number) else {
                throw BridgeError(
                    code: "unsupported_value",
                    message: "Blob values must be an array of byte numbers (0-255)"
                )
            }
            let value = number.intValue
            guard value >= 0, value <= 255 else {
                throw BridgeError(
                    code: "unsupported_value",
                    message: "Blob byte values must be between 0 and 255"
                )
            }
            bytes.append(UInt8(value))
        }
        return bytes
    }
}
