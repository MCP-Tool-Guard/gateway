# Source attribution

The agent construction in `chat.py` adapts the following reference workspace assistant patterns:

- `agent_applications/workspace_assistant/agent.py`. The `ChatOpenAI`, MCP tool loading, bounded model calls, and message-history pattern. The initial extraction used `create_agent`; the current implementation uses an explicit bounded loop that stops after a text-only response and dispatches MCP calls serially to enforce safety barriers.
- `demo/web.py`. The standalone FastAPI application and streaming response presentation pattern.
- `demo/static/app.js`. The vanilla browser chat and per-tool activity presentation informed this smaller client. The evaluator, authentication, NLIP, and guard interface were not copied.

Copyright (c) 2026 NLIP Protocol maintainers.

The upstream MIT permission notice is reproduced in `LICENSE`. New chat code uses the same MIT terms. This demo does not import or redistribute the reference workspace benchmark data.
