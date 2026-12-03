"""A stand-in for vLLM's OpenAI server: a deterministic toy model with real-shaped streaming logprobs.
`--seed` plays the role of the weights; a different seed is a different model."""
import argparse
import hashlib
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VOCAB = [" the", " cat", " sat", " on", " a", " mat", ".", " and", " dog", " ran", " fast", " slow", " red", " blue", " big", " small"]


def positions(seed, prompt, n):
    out = []
    for i in range(n):
        h = hashlib.sha256(f"{seed}|{prompt}|{i}".encode()).digest()
        start, step = h[0] % 16, (h[1] % 8) * 2 + 1
        top = [{"token": VOCAB[(start + k * step) % 16], "logprob": -0.2 - k * 0.9 - h[10 + k] / 255 * 0.3} for k in range(5)]
        out.append(top)
    return out


def handler(seed):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            prompt = json.dumps(body["messages"])
            n = min(int(body.get("max_tokens") or 16), 256)
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.send_header("transfer-encoding", "chunked")
            self.end_headers()

            def emit(obj):
                data = f"data: {obj}\n\n".encode() if isinstance(obj, str) else f"data: {json.dumps(obj)}\n\n".encode()
                self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))

            for top in positions(seed, prompt, n):
                choice = {"index": 0, "delta": {"content": top[0]["token"]}, "finish_reason": None}
                if body.get("logprobs"):
                    k = int(body.get("top_logprobs") or 0)
                    choice["logprobs"] = {"content": [{"token": top[0]["token"], "logprob": top[0]["logprob"], "top_logprobs": top[:k]}]}
                emit({"id": "x", "object": "chat.completion.chunk", "model": body["model"], "choices": [choice]})
            emit({"id": "x", "object": "chat.completion.chunk", "model": body["model"], "choices": [{"index": 0, "delta": {}, "finish_reason": "length"}]})
            emit("[DONE]")
            self.wfile.write(b"0\r\n\r\n")

        def log_message(self, *a):
            pass
    return H


if __name__ == "__main__":
    a = argparse.ArgumentParser(); a.add_argument("--port", type=int, default=9000); a.add_argument("--seed", default="real")
    args = a.parse_args()
    ThreadingHTTPServer(("127.0.0.1", args.port), handler(args.seed)).serve_forever()
