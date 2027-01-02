import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from "@nestjs/common";
import { loadCollaborationConfig } from "./config";
import { CollaborationActor } from "./control/collaboration-actor";
import { CollaborationSignalingAdapter } from "./signaling/collaboration-signaling-adapter";

@Injectable()
export class CollaborationRuntime
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(CollaborationRuntime.name);
  private readonly adapter: CollaborationSignalingAdapter;

  constructor() {
    const resolved = loadCollaborationConfig();
    const actor = new CollaborationActor({
      heartbeatTimeoutMs: resolved.heartbeatTimeoutMs,
      sweepIntervalMs: resolved.sweepIntervalMs,
      participantSyncIntervalMs: resolved.participantSyncIntervalMs,
      maxRooms: resolved.maxRooms,
      maxChatMessagesPerRoom: resolved.maxChatMessagesPerRoom,
    });
    this.adapter = new CollaborationSignalingAdapter(resolved, actor);
  }

  onModuleInit(): void {
    this.adapter.start();
    this.logger.log("collaboration controller started");
  }

  onApplicationShutdown(): void {
    this.adapter.close();
    this.logger.log("collaboration controller stopped");
  }
}
