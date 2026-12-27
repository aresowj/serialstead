import Foundation
import CoreFoundation
import CloudKit
import Capacitor

@objc(CloudKitBridgePlugin)
public class CloudKitBridgePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CloudKitBridgePlugin"
    public let jsName = "CloudKitBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "push", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pullSince", returnType: CAPPluginReturnPromise)
    ]

    private static let zoneName = "LibraryZone"
    private static let tombstoneRecordType = "Tombstone"
    private static let maxInlineAssetBytes = 1_000_000
    private static let tableToRecordType: [String: String] = [
        "works": "Work",
        "chapters": "Chapter",
        "chapter_versions": "ChapterVersion",
        "bookmarks": "Bookmark",
        "reading_progress": "ReadingProgress"
    ]
    private static let recordTypeToTable: [String: String] = [
        "Work": "works",
        "Chapter": "chapters",
        "ChapterVersion": "chapter_versions",
        "Bookmark": "bookmarks",
        "ReadingProgress": "reading_progress"
    ]

    private var zoneID: CKRecordZone.ID {
        CKRecordZone.ID(zoneName: Self.zoneName, ownerName: CKCurrentUserDefaultName)
    }

    private var database: CKDatabase {
        CKContainer.default().privateCloudDatabase
    }

    private enum CloudKitBridgeError: LocalizedError {
        case unavailable
        case invalidToken
        case missingToken
        case missingTable
        case missingSyncUID
        case missingTimestamp
        case unsupportedTable(String)
        case assetWriteFailed

        var errorDescription: String? {
            switch self {
            case .unavailable:
                return "CloudKit bridge requires iOS 15 or later."
            case .invalidToken:
                return "Invalid CloudKit sync token."
            case .missingToken:
                return "CloudKit did not return a sync token."
            case .missingTable:
                return "Sync record requires table."
            case .missingSyncUID:
                return "Sync record requires sync_uid."
            case .missingTimestamp:
                return "Sync record requires updated_at or created_at."
            case .unsupportedTable(let table):
                return "Unsupported CloudKit sync table: \(table)"
            case .assetWriteFailed:
                return "Failed to write a CloudKit asset file."
            }
        }
    }

    private enum RecordOutput {
        case record([String: Any])
        case tombstone([String: Any])
    }

    @objc public func available(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            self.resolve(call, ["available": false])
            return
        }

        CKContainer.default().accountStatus { status, _ in
            self.resolve(call, ["available": status == .available])
        }
    }

    @objc public func push(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            self.reject(call, "CloudKit bridge requires iOS 15 or later.", code: "UNAVAILABLE", error: CloudKitBridgeError.unavailable)
            return
        }

        let recordInputs = self.dictionaries(from: call.getArray("records"))
        let tombstoneInputs = self.dictionaries(from: call.getArray("tombstones"))
        let tempDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("serialstead-cloudkit-\(UUID().uuidString)", isDirectory: true)

        let recordsToSave: [CKRecord]
        do {
            try FileManager.default.createDirectory(at: tempDirectory, withIntermediateDirectories: true)
            recordsToSave = try self.buildRecords(
                recordInputs: recordInputs,
                tombstoneInputs: tombstoneInputs,
                tempDirectory: tempDirectory
            )
        } catch {
            self.removeDirectory(tempDirectory)
            self.reject(call, "Invalid CloudKit push payload: \(error.localizedDescription)", code: "INVALID_PAYLOAD", error: error)
            return
        }

        if recordsToSave.isEmpty {
            self.removeDirectory(tempDirectory)
            // Ensure the zone exists before reading its change token, so an
            // initial empty push on a fresh container still succeeds.
            self.ensureZone { zoneResult in
                switch zoneResult {
                case .failure(let error):
                    self.rejectError(call, "CloudKit zone setup failed", error, errorCode: "ZONE_FAILED")
                case .success:
                    self.fetchLatestToken { result in
                        switch result {
                        case .success(let token):
                            self.resolve(call, ["token": token])
                        case .failure(let error):
                            self.rejectError(call, "CloudKit push failed", error, errorCode: "PUSH_FAILED")
                        }
                    }
                }
            }
            return
        }

        self.ensureZone { zoneResult in
            switch zoneResult {
            case .failure(let error):
                self.removeDirectory(tempDirectory)
                self.rejectError(call, "CloudKit zone setup failed", error, errorCode: "ZONE_FAILED")
            case .success:
                let operation = CKModifyRecordsOperation(recordsToSave: recordsToSave, recordIDsToDelete: nil)
                operation.savePolicy = .allKeys
                operation.modifyRecordsCompletionBlock = { _, _, error in
                    self.removeDirectory(tempDirectory)
                    if let error = error {
                        self.rejectError(call, "CloudKit push failed", error, errorCode: "PUSH_FAILED")
                        return
                    }
                    self.fetchLatestToken { tokenResult in
                        switch tokenResult {
                        case .success(let token):
                            self.resolve(call, ["token": token])
                        case .failure(let tokenError):
                            self.rejectError(call, "CloudKit token fetch failed", tokenError, errorCode: "TOKEN_FAILED")
                        }
                    }
                }
                self.database.add(operation)
            }
        }
    }

    @objc public func pullSince(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            self.reject(call, "CloudKit bridge requires iOS 15 or later.", code: "UNAVAILABLE", error: CloudKitBridgeError.unavailable)
            return
        }

        let previousToken: CKServerChangeToken?
        do {
            previousToken = try self.decodeToken(call.getString("token"))
        } catch {
            self.reject(call, "Invalid CloudKit sync token.", code: "INVALID_TOKEN", error: error)
            return
        }

        self.ensureZone { zoneResult in
            switch zoneResult {
            case .failure(let error):
                self.rejectError(call, "CloudKit zone setup failed", error, errorCode: "ZONE_FAILED")
            case .success:
                self.fetchChanges(since: previousToken) { result in
                    switch result {
                    case .success(let payload):
                        self.resolve(call, payload)
                    case .failure(let error):
                        self.rejectError(call, "CloudKit pull failed", error, errorCode: "PULL_FAILED")
                    }
                }
            }
        }
    }

    // MARK: - Zone and change operations

    @available(iOS 15.0, *)
    private func ensureZone(completion: @escaping (Result<Void, Error>) -> Void) {
        let zone = CKRecordZone(zoneID: self.zoneID)
        self.database.save(zone) { _, error in
            if let error = error as? CKError, error.code == .zoneAlreadyExists {
                completion(.success(()))
                return
            }
            if let error = error {
                completion(.failure(error))
                return
            }
            completion(.success(()))
        }
    }

    @available(iOS 15.0, *)
    private func fetchLatestToken(completion: @escaping (Result<String, Error>) -> Void) {
        let configuration = CKFetchRecordZoneChangesConfiguration()
        configuration.previousServerChangeToken = nil
        let operation = CKFetchRecordZoneChangesOperation(
            recordZoneIDs: [self.zoneID],
            configurations: [self.zoneID: configuration]
        )
        operation.fetchAllChanges = true

        var latestToken: CKServerChangeToken?
        let lock = NSLock()

        operation.recordZoneChangeTokensUpdatedBlock = { _, token, _ in
            if let token = token {
                lock.lock()
                latestToken = token
                lock.unlock()
            }
        }
        operation.recordZoneFetchCompletionBlock = { _, token, _, _, _ in
            if let token = token {
                lock.lock()
                latestToken = token
                lock.unlock()
            }
        }
        operation.fetchRecordZoneChangesCompletionBlock = { error in
            if let error = error {
                completion(.failure(error))
                return
            }
            lock.lock()
            let token = latestToken
            lock.unlock()
            guard let token = token else {
                completion(.failure(CloudKitBridgeError.missingToken))
                return
            }
            let encoded = self.encodeToken(token)
            if encoded.isEmpty {
                completion(.failure(CloudKitBridgeError.missingToken))
            } else {
                completion(.success(encoded))
            }
        }
        self.database.add(operation)
    }

    @available(iOS 15.0, *)
    private func fetchChanges(since previousToken: CKServerChangeToken?, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        let configuration = CKFetchRecordZoneChangesConfiguration()
        configuration.previousServerChangeToken = previousToken
        let operation = CKFetchRecordZoneChangesOperation(
            recordZoneIDs: [self.zoneID],
            configurations: [self.zoneID: configuration]
        )
        operation.fetchAllChanges = true

        var records: [[String: Any]] = []
        var tombstones: [[String: Any]] = []
        var latestToken: CKServerChangeToken? = previousToken
        let lock = NSLock()

        operation.recordChangedBlock = { record in
            guard let output = self.output(from: record) else { return }
            lock.lock()
            switch output {
            case .record(let record):
                records.append(record)
            case .tombstone(let tombstone):
                tombstones.append(tombstone)
            }
            lock.unlock()
        }
        operation.recordWithIDWasDeletedBlock = { recordID, recordType in
            guard let table = Self.recordTypeToTable[recordType] else { return }
            let tombstone: [String: Any] = [
                "sync_uid": recordID.recordName,
                "table_name": table,
                "deleted_at": self.isoNow()
            ]
            lock.lock()
            tombstones.append(tombstone)
            lock.unlock()
        }
        operation.recordZoneChangeTokensUpdatedBlock = { _, token, _ in
            if let token = token {
                lock.lock()
                latestToken = token
                lock.unlock()
            }
        }
        operation.recordZoneFetchCompletionBlock = { _, token, _, _, _ in
            if let token = token {
                lock.lock()
                latestToken = token
                lock.unlock()
            }
        }
        operation.fetchRecordZoneChangesCompletionBlock = { error in
            if let error = error {
                completion(.failure(error))
                return
            }
            lock.lock()
            let token = latestToken
            let recordsSnapshot = records
            let tombstonesSnapshot = tombstones
            lock.unlock()
            guard let token = token else {
                completion(.failure(CloudKitBridgeError.missingToken))
                return
            }
            let encoded = self.encodeToken(token)
            if encoded.isEmpty {
                completion(.failure(CloudKitBridgeError.missingToken))
                return
            }
            completion(.success([
                "records": recordsSnapshot,
                "tombstones": tombstonesSnapshot,
                "token": encoded
            ]))
        }
        self.database.add(operation)
    }

    // MARK: - Push payload conversion

    @available(iOS 15.0, *)
    private func buildRecords(
        recordInputs: [[String: Any]],
        tombstoneInputs: [[String: Any]],
        tempDirectory: URL
    ) throws -> [CKRecord] {
        var records: [CKRecord] = []

        for raw in recordInputs {
            let normalized = try self.normalizedRecord(raw)
            let table = normalized["table"] as? String ?? ""
            let syncUID = normalized["sync_uid"] as? String ?? ""
            guard let recordType = Self.tableToRecordType[table] else {
                throw CloudKitBridgeError.unsupportedTable(table)
            }

            let recordID = CKRecord.ID(recordName: syncUID, zoneID: self.zoneID)
            let record = CKRecord(recordType: recordType, recordID: recordID)

            var fields = normalized
            if fields["updated_at"] == nil, let createdAt = fields["created_at"] {
                fields["updated_at"] = createdAt
            }

            for (key, value) in fields {
                if key == "table" || key == "id" { continue }
                if let string = value as? String,
                   (key == "body_text" || key == "cover"),
                   string.utf8.count > Self.maxInlineAssetBytes {
                    guard let data = string.data(using: .utf8) else {
                        throw CloudKitBridgeError.assetWriteFailed
                    }
                    let assetURL = tempDirectory.appendingPathComponent("\(UUID().uuidString)-\(key).asset")
                    do {
                        try data.write(to: assetURL, options: .atomic)
                    } catch {
                        throw CloudKitBridgeError.assetWriteFailed
                    }
                    record.setObject(CKAsset(fileURL: assetURL), forKey: key)
                } else if let recordValue = self.cloudKitValue(value) {
                    record.setObject(recordValue, forKey: key)
                }
            }
            records.append(record)
        }

        for raw in tombstoneInputs {
            let tombstone = try self.normalizedTombstone(raw)
            let syncUID = tombstone["sync_uid"] as? String ?? ""
            let table = tombstone["table_name"] as? String ?? ""
            let deletedAt = tombstone["deleted_at"] as? String ?? ""

            let recordName = "tombstone:\(table):\(syncUID)"
            let recordID = CKRecord.ID(recordName: recordName, zoneID: self.zoneID)
            let record = CKRecord(recordType: Self.tombstoneRecordType, recordID: recordID)
            record.setObject(syncUID as NSString, forKey: "sync_uid")
            record.setObject(table as NSString, forKey: "table_name")
            record.setObject(deletedAt as NSString, forKey: "deleted_at")
            records.append(record)
        }

        return records
    }

    private func normalizedRecord(_ raw: [String: Any]) throws -> [String: Any] {
        let source: [String: Any]
        if let wrapped = self.asDictionary(raw["record"]) {
            source = wrapped
        } else {
            source = raw
        }

        var out: [String: Any] = [:]
        for (key, value) in source {
            if key == "op" || key == "kind" || key == "record" { continue }
            if let converted = self.jsonSafeInput(value) {
                out[key] = converted
            }
        }

        let table = (out["table"] as? String) ?? (out["table_name"] as? String) ?? ""
        let syncUID = (out["sync_uid"] as? String) ?? (out["uid"] as? String) ?? ""
        let updatedAt = (out["updated_at"] as? String) ?? (out["created_at"] as? String) ?? ""

        guard !table.isEmpty else { throw CloudKitBridgeError.missingTable }
        guard !syncUID.isEmpty else { throw CloudKitBridgeError.missingSyncUID }
        guard !updatedAt.isEmpty else { throw CloudKitBridgeError.missingTimestamp }

        out["table"] = table
        out["sync_uid"] = syncUID
        out["updated_at"] = updatedAt
        return out
    }

    private func normalizedTombstone(_ raw: [String: Any]) throws -> [String: Any] {
        let source: [String: Any]
        if let wrapped = self.asDictionary(raw["tombstone"]) {
            source = wrapped
        } else {
            source = raw
        }

        let rawTable = source["table_name"] ?? source["table"]
        let rawSyncUID = source["sync_uid"] ?? source["uid"]
        let rawDeletedAt = source["deleted_at"] ?? source["updated_at"]
        let table = (self.jsonSafeInput(rawTable) as? String) ?? ""
        let syncUID = (self.jsonSafeInput(rawSyncUID) as? String) ?? ""
        let deletedAt = (self.jsonSafeInput(rawDeletedAt) as? String) ?? ""

        guard !table.isEmpty else { throw CloudKitBridgeError.missingTable }
        guard !syncUID.isEmpty else { throw CloudKitBridgeError.missingSyncUID }
        guard !deletedAt.isEmpty else { throw CloudKitBridgeError.missingTimestamp }

        return [
            "sync_uid": syncUID,
            "table_name": table,
            "deleted_at": deletedAt
        ]
    }

    private func cloudKitValue(_ value: Any) -> CKRecordValue? {
        if value is NSNull { return nil }
        if let string = value as? String { return string as NSString }
        if let number = value as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return NSNumber(value: number.boolValue) }
            let type = String(cString: number.objCType)
            if type == "f" || type == "d" { return NSNumber(value: number.doubleValue) }
            return NSNumber(value: number.int64Value)
        }
        if let bool = value as? Bool { return NSNumber(value: bool) }
        if let int = value as? Int64 { return NSNumber(value: int) }
        if let int = value as? Int { return NSNumber(value: int) }
        if let double = value as? Double { return NSNumber(value: double) }
        if let date = value as? Date { return date as NSDate }
        if let array = value as? [Any] {
            guard JSONSerialization.isValidJSONObject(array),
                  let data = try? JSONSerialization.data(withJSONObject: array),
                  let string = String(data: data, encoding: .utf8) else { return nil }
            return string as NSString
        }
        if let dict = value as? [String: Any] {
            guard JSONSerialization.isValidJSONObject(dict),
                  let data = try? JSONSerialization.data(withJSONObject: dict),
                  let string = String(data: data, encoding: .utf8) else { return nil }
            return string as NSString
        }
        return String(describing: value) as NSString
    }

    // MARK: - Pull output conversion

    private func output(from record: CKRecord) -> RecordOutput? {
        if record.recordType == Self.tombstoneRecordType {
            let syncUID = (self.jsonValue(record["sync_uid"] as Any?) as? String) ?? record.recordID.recordName
            let table = self.jsonValue(record["table_name"] as Any?) as? String ?? ""
            let deletedAt = self.jsonValue(record["deleted_at"] as Any?) as? String ?? ""
            guard !syncUID.isEmpty, !table.isEmpty, !deletedAt.isEmpty else { return nil }
            return .tombstone([
                "sync_uid": syncUID,
                "table_name": table,
                "deleted_at": deletedAt
            ])
        }

        guard let table = Self.recordTypeToTable[record.recordType] else { return nil }
        var out: [String: Any] = [:]
        for key in record.allKeys() {
            guard let value = self.jsonValue(record[key] as Any?) else { continue }
            if value is NSNull { continue }
            out[key] = value
        }

        out["table"] = table
        if out["sync_uid"] == nil {
            out["sync_uid"] = record.recordID.recordName
        }
        if out["updated_at"] == nil, let createdAt = out["created_at"] as? String {
            out["updated_at"] = createdAt
        }
        return .record(out)
    }

    private func jsonValue(_ value: Any?) -> Any? {
        guard let value = value else { return nil }
        if value is NSNull { return NSNull() }
        if let string = value as? String { return string }
        if let asset = value as? CKAsset {
            guard let url = asset.fileURL, let data = try? Data(contentsOf: url) else { return nil }
            return String(data: data, encoding: .utf8) ?? data.base64EncodedString()
        }
        if let number = value as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue }
            let type = String(cString: number.objCType)
            if type == "f" || type == "d" { return number.doubleValue }
            return number.intValue
        }
        if let date = value as? Date {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return formatter.string(from: date)
        }
        if let data = value as? Data { return data.base64EncodedString() }
        if let reference = value as? CKRecord.Reference { return reference.recordID.recordName }
        if let array = value as? [Any] {
            return array.compactMap { self.jsonValue($0) }
        }
        if let dict = value as? [String: Any] {
            var out: [String: Any] = [:]
            for (key, item) in dict {
                if let converted = self.jsonValue(item) { out[key] = converted }
            }
            return out
        }
        return String(describing: value)
    }

    // MARK: - JS value helpers

    private func jsonSafeInput(_ value: Any) -> Any? {
        if value is NSNull { return nil }
        if let string = value as? String { return string }
        if let number = value as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue }
            let type = String(cString: number.objCType)
            if type == "f" || type == "d" { return number.doubleValue }
            return number.int64Value
        }
        if let bool = value as? Bool { return bool }
        if let int = value as? Int { return int }
        if let int = value as? Int64 { return int }
        if let double = value as? Double { return double }
        if let date = value as? Date {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return formatter.string(from: date)
        }
        if let array = self.asArray(value) {
            return array.compactMap { self.jsonSafeInput($0) }
        }
        if let dict = self.asDictionary(value) {
            var out: [String: Any] = [:]
            for (key, item) in dict {
                if let converted = self.jsonSafeInput(item) { out[key] = converted }
            }
            return out
        }
        return nil
    }

    private func dictionaries(from array: JSArray?) -> [[String: Any]] {
        guard let array = array else { return [] }
        var out: [[String: Any]] = []
        for item in array {
            if let dict = self.asDictionary(item) {
                out.append(dict)
            }
        }
        return out
    }

    private func asDictionary(_ value: Any?) -> [String: Any]? {
        guard let value = value, !(value is NSNull) else { return nil }
        if let dict = value as? [String: Any] { return dict }
        if let dict = value as? JSObject {
            var out: [String: Any] = [:]
            for (key, item) in dict { out[key] = item }
            return out
        }
        if let dict = value as? NSDictionary {
            var out: [String: Any] = [:]
            for (key, item) in dict {
                if let key = key as? String { out[key] = item }
            }
            return out
        }
        return nil
    }

    private func asArray(_ value: Any?) -> [Any]? {
        guard let value = value, !(value is NSNull) else { return nil }
        if let array = value as? [Any] { return array }
        if let array = value as? JSArray { return array.map { $0 as Any } }
        if let array = value as? NSArray { return array.map { $0 } }
        return nil
    }

    // MARK: - Token and error helpers

    @available(iOS 15.0, *)
    private func encodeToken(_ token: CKServerChangeToken?) -> String {
        guard let token = token else { return "" }
        do {
            let data = try NSKeyedArchiver.archivedData(withRootObject: token, requiringSecureCoding: true)
            return data.base64EncodedString()
        } catch {
            return ""
        }
    }

    @available(iOS 15.0, *)
    private func decodeToken(_ raw: String?) throws -> CKServerChangeToken? {
        guard let raw = raw, !raw.isEmpty else { return nil }
        guard let data = Data(base64Encoded: raw) else {
            throw CloudKitBridgeError.invalidToken
        }
        do {
            return try NSKeyedUnarchiver.unarchivedObject(ofClass: CKServerChangeToken.self, from: data)
        } catch {
            throw CloudKitBridgeError.invalidToken
        }
    }

    private func isoNow() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: Date())
    }

    private func removeDirectory(_ url: URL) {
        try? FileManager.default.removeItem(at: url)
    }

    private func resolve(_ call: CAPPluginCall, _ data: [String: Any]) {
        DispatchQueue.main.async {
            call.resolve(data)
        }
    }

    private func reject(_ call: CAPPluginCall, _ message: String, code: String, error: Error? = nil) {
        DispatchQueue.main.async {
            call.reject(message, code, error)
        }
    }

    private func rejectError(_ call: CAPPluginCall, _ prefix: String, _ error: Error, errorCode: String) {
        let ckError = error as? CKError
        var message = "\(prefix): \(error.localizedDescription)"
        var code = errorCode

        if let ckError = ckError {
            if ckError.code == .partialFailure {
                code = "PARTIAL_FAILURE"
                if let partial = ckError.userInfo[CKPartialErrorsByItemIDKey] as? [AnyHashable: Any], !partial.isEmpty {
                    let details = partial
                        .map { "\($0.key): \($0.value)" }
                        .sorted()
                        .joined(separator: "; ")
                    message = "\(prefix): partial failure (\(details))"
                }
            } else if ckError.code == .notAuthenticated {
                message = "\(prefix): iCloud account is not signed in"
            } else if ckError.code == .zoneNotFound {
                message = "\(prefix): CloudKit zone not found"
            }
        }

        DispatchQueue.main.async {
            call.reject(message, code, error)
        }
    }
}
