# Cerebras Playground

Local web playground for chatting with **qwen-3.8-27b** on Cerebras.

- Streaming responses with a collapsible "Thinking" panel for reasoning output
- Image input (paste, drag & drop, or file picker)
- Controls for reasoning effort, temperature, top_p, max tokens, and system prompt
- Token counts, speed (tok/s), timing, and estimated cost per response

The API key never reaches the browser: the server proxies chat requests to Cerebras.
The key is resolved from `CEREBRAS_API_KEY` (environment) or a local `.key` file
(mode `0600`), which you can create by pasting a key into the UI sidebar — it is
verified against `GET /v1/models` before being saved.

## Run

```sh
node server.mjs
```

Then open http://127.0.0.1:3000

Options:

```sh
PORT=8080 HOST=0.0.0.0 node server.mjs   # change bind address/port
CEREBRAS_API_KEY=*** node server.mjs     # use env instead of the .key file
```

No dependencies — just Node.js. The key is never logged or exposed via any API
(`GET /api/status` only reports whether a key is present and where it came from).