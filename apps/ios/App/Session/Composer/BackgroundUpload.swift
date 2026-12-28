@preconcurrency import BackgroundTasks
import UIKit
import ZerosCore

/// One system progress display for a transfer the person started in the foreground.
@MainActor final class BackgroundUpload: AttachmentActivity {
    private let id: String
    private var batch: AttachmentProgress
    private let expire: @MainActor @Sendable (Bool) async -> Void
    private var task: BGContinuedProcessingTask?
    private var finished = false

    private init(id: String, batch: AttachmentProgress, expire: @escaping @MainActor @Sendable (Bool) async -> Void) {
        self.id = id
        self.batch = batch
        self.expire = expire
    }

    static func begin(_ batch: AttachmentProgress, expire: @escaping @MainActor @Sendable (Bool) async -> Void) -> BackgroundUpload? {
        guard UIApplication.shared.applicationState == .active, let bundle = Bundle.main.bundleIdentifier else { return nil }
        let id = bundle + ".upload." + UUID().uuidString
        let upload = BackgroundUpload(id: id, batch: batch, expire: expire)
        let scheduler = BGTaskScheduler.shared
        guard scheduler.register(forTaskWithIdentifier: id, using: .main, launchHandler: { [weak upload] task in
            MainActor.assumeIsolated {
                guard let upload, !upload.finished, let continued = task as? BGContinuedProcessingTask else {
                    return task.setTaskCompleted(success: false)
                }
                upload.start(continued)
            }
        }) else { return nil }
        let request = BGContinuedProcessingTaskRequest(identifier: id, title: batch.title, subtitle: upload.percent)
        request.strategy = .fail
        do {
            try scheduler.submit(request)
            return upload
        } catch {
            return nil
        }
    }

    private func start(_ task: BGContinuedProcessingTask) {
        self.task = task
        task.expirationHandler = { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, !finished else { return }
                finish(false)
                await expire(UIApplication.shared.applicationState == .active)
            }
        }
        progress(batch)
    }

    private var percent: String { "\(batch.sent * 100 / max(1, batch.total))%" }

    func progress(_ batch: AttachmentProgress) {
        self.batch = batch
        task?.progress.totalUnitCount = Int64(batch.total)
        task?.progress.completedUnitCount = Int64(batch.sent)
        task?.updateTitle(batch.title, subtitle: percent)
    }

    func finish(_ success: Bool) {
        guard !finished else { return }
        finished = true
        if let task {
            if success { task.progress.completedUnitCount = Int64(batch.total) }
            task.setTaskCompleted(success: success)
            self.task = nil
        } else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: id)
        }
    }
}
