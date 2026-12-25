import { defineChannel } from "@theopenbee/channel-sdk";

import { createGitHubChannel } from "../../dist/github.js";

defineChannel(createGitHubChannel({ timings: { retryAttempts: 2, retryDelayMs: 1 } }));
