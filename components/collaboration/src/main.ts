import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { NestApplicationContextOptions } from "@nestjs/common/interfaces/nest-application-context-options.interface";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap(): Promise<void> {
  const options = new NestApplicationContextOptions();
  options.logger = ["log", "warn", "error"];
  const app = await NestFactory.createApplicationContext(AppModule, options);
  app.enableShutdownHooks();
}

void bootstrap().catch((error: unknown) => {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  Logger.error(message, undefined, "CollaborationBootstrap");
  process.exitCode = 1;
});
