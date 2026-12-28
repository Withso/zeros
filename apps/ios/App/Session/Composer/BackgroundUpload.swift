@preconcurrency import BackgroundTasks
import UIKit
import ZerosCore

/// One system progress display for a transfer the person started in the foreground.
@MainActor final class BackgroundUpload: AttachmentActivity {
    private let id: String
    private let name: String
    private let size: Int
    private let expire: @Sendable () async -> Void
    private var task: BGContinuedProcessingTask?
    private var sent = 0
    private var finished = false

    private init(id: String, item: ComposerItem, expire: @escaping @Sendable () async -> Void) {
        self.id = id
        name = item.name
        size = item.size
        self.expire = expire
    }

    static func begin(_ item: ComposerItem, expire: @escaping @Sendable () async -> Void) -> BackgroundUpload? {
        guard UIApplication.shared.applicationState == .active, let bundle = Bundle.main.bundleIdentifier else { return nil }
        let id = bundle + ".upload." + UUID().uuidString
        let upload = BackgroundUpload(id: id, item: item, expire: expire)
        let scheduler = BGTaskScheduler.shared
        guard scheduler.register(forTaskWithIdentifier: id, using: .main, launchHandler: { [weak upload] task in
            MainActor.assumeIsolated {
                guard let upload, !upload.finished, let continued = task as? BGContinuedProcessingTask else {
                    return task.setTaskCompleted(success: false)
                }
                upload.start(continued)
            }
        }) else { return nil }
        let request = BGContinuedProcessingTaskRequest(identifier: id, title: item.name, subtitle: "0%")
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
                await expire()
            }
        }
        task.progress.totalUnitCount = Int64(size)
        progress(sent)
    }

    func progress(_ bytes: Int) {
        sent = min(bytes, size)
        task?.progress.completedUnitCount = Int64(sent)
        task?.updateTitle(name, subtitle: "\(sent * 100 / size)%")
    }

    func finish(_ success: Bool) {
        guard !finished else { return }
        finished = true
        if let task {
            if success { progress(size) }
            task.setTaskCompleted(success: success)
            self.task = nil
        } else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: id)
        }
    }
}
