#!/usr/bin/env node
import { bridgeFromEnv, connectTaskflowAcpStdio } from "../src/runtime/taskflowAcp.js";

connectTaskflowAcpStdio(bridgeFromEnv());
