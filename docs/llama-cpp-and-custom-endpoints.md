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
