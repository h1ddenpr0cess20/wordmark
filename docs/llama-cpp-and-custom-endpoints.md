# llama.cpp and Custom Endpoints

Wordmark speaks the OpenAI **Responses API** (`POST <base>/responses`). Besides OpenAI, xAI, OpenRouter, LM Studio, and Ollama, it can talk to:

- **llama.cpp**: the `llama-server` binary from [llama.cpp](https://github.com/ggml-org/llama.cpp).
- **Custom endpoint**: any other server that implements the Responses API, such as vLLM, SGLang, LiteLLM, or a hosted gateway.

Both are treated like the other self-hosted providers. The API key is optional, attached documents are extracted and searched in the browser, and only the core Responses API is assumed, with no Files API, vector stores, or cloud-only `include` fields. Neither is sent `store: true` or a `previous_response_id`; every request carries the full (windowed) history instead.

## llama.cpp

1. Start the server with a chat model, for example:

   ```bash
   llama-server -m qwen3-8b-q4_k_m.gguf --port 8080 --jinja
   ```

   `--jinja` uses the model's own chat template, which tool calling needs. Add `--api-key <key>` to require a key, and `--host 0.0.0.0` to reach it from other devices.
2. In Wordmark, open **Settings → API Keys → llama.cpp**, enter the base URL (default `http://localhost:8080`, without `/v1`), plus the key if you set one, and click **Save llama.cpp Settings**.
3. Select **llama.cpp (Local)** in **Settings → Model**. The model list comes from `<base>/v1/models`. Without `--alias`, `llama-server` reports the model under its file path; Wordmark shows just the file name. Pass `--alias` to choose the name yourself.

Notes:

- Earlier assistant replies are sent with `type: "message"`. llama-server's converter rejects unlabeled ones ("Cannot determine type of 'item'"). The label is valid in the Responses API, so the custom endpoint gets it too.
- The instruction message is sent with the `system` role. `llama-server` translates Responses requests into chat completions rendered by the model's template, and templates reliably know `system` but not `developer`.
- If Wordmark runs on the same machine from `npm run preview` or Docker (both on port 8080 by default), start `llama-server` on another port.
- For document retrieval, run a second `llama-server` with an embedding model and `--embeddings`. Any listed model whose id contains `embed` is used for retrieval rather than chat.
- The server must answer browser CORS preflights. `llama-server` does by default.

### MCP servers

OpenAI and xAI run MCP servers themselves: Wordmark hands them the server's URL and they connect. `llama-server` cannot. It turns every request into chat-completion messages and keeps only plain function tools, so a hosted `mcp` tool is dropped (its log says `unsupported Responses tool type 'mcp' skipped`) and the model never learns the server exists.

With llama.cpp selected, **Wordmark connects to the MCP server itself, from the browser**. Before each message it lists the server's tools, offers them to the model as function tools named `<label>__<tool>` (for example `docs__search`), and runs the calls the model makes. The **Require Approval** setting still applies: with "Always" an Allow/Deny dialog names the server, the tool, and its arguments before anything is sent.

What the server has to provide:

- **Streamable HTTP**: one URL that accepts JSON-RPC `POST`s, such as `http://localhost:9404/mcp`. Servers that only offer the older HTTP+SSE transport (a separate `/sse` endpoint) are not supported.
- **CORS**, because the request comes from the page and not from a server. It must answer the preflight and allow the `Content-Type`, `Accept`, `Mcp-Session-Id`, and `MCP-Protocol-Version` request headers. If it hands out session ids, it should also list `Mcp-Session-Id` in `Access-Control-Expose-Headers`; without that, Wordmark works without a session, which most servers accept.
- **Reachability from your browser**, not from llama.cpp. The server may be on `localhost` or your network.

Notes:

- Tools are listed again when the list is more than five minutes old, and a server that failed is retried after twenty seconds. If a server cannot be reached, a notification says why and the turn carries on without its tools.
- Only text results reach the model. Images, audio, and binary resources are replaced by a one-line note, and a result over 24,000 characters is cut, because local models have small contexts.
- Pick a model whose chat template supports tool calling and start `llama-server` with `--jinja`. Many tools at once strain small models; turn off the servers you do not need in **Settings → Tools**.
- The **Custom endpoint** still sends MCP servers as hosted `mcp` tools. That works only if the gateway runs them itself.

## Custom endpoint

1. Open **Settings → API Keys → Custom Endpoint**.
2. Enter the **full base URL including its API prefix**, for example `https://inference.example.com/v1` or `http://gpu-box:8000/v1`. Requests go to `<base>/responses` and models are listed from `<base>/models`. Unlike the local providers, `/v1` is not added for you, because gateways use other prefixes (`/api/v1`, `/openai/v1`, ...).
3. Optionally enter an API key (sent as `Authorization: Bearer <key>`) and a **Model**. The model is added to the dropdown and is the only option when the server does not list its models.
4. Click **Save Custom Endpoint**, then select **Custom (OpenAI-compatible)** in **Settings → Model**.

Notes:

- A URL typed without a scheme is taken as `http://`. Only `http(s)` URLs are accepted.
- The endpoint must allow cross-origin requests from the page's origin, since requests come straight from the browser.
- The custom endpoint is probed at startup only once a URL is set.
- Base URLs are treated like credentials: they are not included in settings exports and are never applied by an import.

## Troubleshooting

- **"Failed to connect"**: check the URL and port, that the server is running, and that it answers CORS preflights. Open the URL plus `/models` in a browser tab to check that it responds.
- **Requests fail with 404 on `/responses`**: the server does not implement the Responses API. Older `llama-server` builds only have `/v1/chat/completions`, so update llama.cpp.
- **Tool calls do nothing**: the model or server may not support tool calling. For llama.cpp, start the server with `--jinja`.
- **An MCP server is enabled but the model never uses it** (llama.cpp): a notification names the problem when the server cannot be listed. "The browser could not reach it" almost always means missing CORS headers: open the browser's developer console and look for a blocked preflight to the MCP URL. An `HTTP 4xx` message means the server rejected the request, often for a missing token, since Wordmark sends no credentials to MCP servers. With the server working, the model may simply not be calling the tool: ask for it by name, or check that the model supports tool calling.
