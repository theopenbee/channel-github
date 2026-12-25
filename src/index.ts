import { defineChannel } from "@theopenbee/channel-sdk";

import { createGitHubChannel } from "./github.js";

defineChannel(createGitHubChannel());
