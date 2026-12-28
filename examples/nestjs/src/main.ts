import "reflect-metadata";
import { NestFactory } from "@nestjs/core";

import { AppModule } from "./app.module.js";

const app = await NestFactory.create(AppModule);
app.enableShutdownHooks();
const port = 8000;
await app.listen(port);
console.log(`NestJS → http://localhost:${port}`);
