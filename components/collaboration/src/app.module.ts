import { Module } from "@nestjs/common";
import { CollaborationRuntime } from "./runtime";

@Module({ providers: [CollaborationRuntime] })
// Nest's decorator supplies the module metadata; an empty body is intentional.
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class AppModule {}
