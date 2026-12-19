"""動画5分カッター をこのPCだけで開くための簡易サーバー(外部には公開しません)."""
import http.server, socketserver, webbrowser, os

PORT = int(os.environ.get("PORT", "8765"))
os.chdir(os.path.dirname(os.path.abspath(__file__)))

class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".js": "text/javascript", ".wasm": "application/wasm", ".html": "text/html"}

socketserver.TCPServer.allow_reuse_address = True   # 閉じた直後に再起動しても動くように
with socketserver.TCPServer(("127.0.0.1", PORT), Handler) as httpd:
    url = f"http://127.0.0.1:{PORT}/"
    print(f"開いています: {url}  (終了はこの画面で Ctrl+C)")
    webbrowser.open(url)
    httpd.serve_forever()
