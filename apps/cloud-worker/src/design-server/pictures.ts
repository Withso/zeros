import { DesignCaptureAdmission } from "@zeros/design-engine/capture-admission";
import { setDesignCaptureConfig } from "@zeros/design-engine/capture-client";
import { startDesignCaptureService, type DesignBatchCaptureHost, type DesignCaptureHost, type DesignCaptureService, type DesignMeasureHost } from "@zeros/design-engine/capture-service";
import { designPreviewUnderPressure } from "../design-preview";

/** This VM's browser, drawing saved frames for the Design engine. */
export interface DesignPictureHost {
  /** The name its pictures carry. */
  renderer(signal: AbortSignal): Promise<string>;
  draw: DesignCaptureHost;
  drawBatch: DesignBatchCaptureHost;
  measure: DesignMeasureHost;
}

/** The canvas's requests that need the browser. Stored pictures are read without it. */
const DRAWING = new Set(["design.preview", "design.thumbnails.render"]);

/** Pictures for the canvas are background work, so they wait while the machine is short of memory. */
class PictureAdmission extends DesignCaptureAdmission {
  constructor(private readonly underPressure: () => boolean) { super(); }
  override reserve(owner: object, id: string, explicit = true): boolean {
    return (explicit || !this.underPressure()) && super.reserve(owner, id, explicit);
  }
}

/** Gives the desktop's capture client the service it expects on this machine, from the first request that needs it until the engine stops. */
export class DesignPictures {
  private service?: Promise<DesignCaptureService>;
  private readonly stopping = new AbortController();

  constructor(private readonly host: DesignPictureHost, private readonly underPressure: () => boolean = designPreviewUnderPressure) {}

  async prepare(op: string): Promise<void> {
    if (DRAWING.has(op)) await this.ready();
  }

  ready(): Promise<unknown> {
    return this.service ??= this.start().catch(error => { this.service = undefined; throw error; });
  }

  private async start(): Promise<DesignCaptureService> {
    const renderer = await this.host.renderer(this.stopping.signal);
    const service = await startDesignCaptureService((input, signal) => this.host.draw(input, signal), new PictureAdmission(this.underPressure),
      (input, signal) => this.host.drawBatch(input, signal), undefined, (input, signal) => this.host.measure(input, signal));
    if (this.stopping.signal.aborted) {
      await service.stop();
      this.stopping.signal.throwIfAborted();
    }
    setDesignCaptureConfig({ url: service.url, token: service.token, renderer });
    return service;
  }

  async stop(): Promise<void> {
    this.stopping.abort(new Error("Design engine stopped."));
    const service = await this.service?.catch(() => undefined);
    if (!service) return;
    setDesignCaptureConfig(undefined);
    await service.stop();
  }
}
