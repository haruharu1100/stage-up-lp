"use client";
import { useState } from "react";

export default function LoginPage() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "ログインできませんでした。");
      } else {
        window.location.href = "/";
      }
    } catch (err) {
      setError(String(err));
    }
    setBusy(false);
  }

  return (
    <div className="card" style={{ maxWidth: 420, margin: "40px auto" }}>
      <h1 style={{ marginTop: 0 }}>ログイン</h1>
      <p style={{ fontSize: 13, color: "#55617a" }}>仕入れセンサーは管理者専用です。</p>
      <form onSubmit={submit}>
        <label htmlFor="pw">パスワード</label>
        <input
          id="pw"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          style={{ width: "100%", margin: "6px 0 12px" }}
        />
        <button className="btn" type="submit" disabled={busy || !password}>
          {busy ? "確認中…" : "ログイン"}
        </button>
        {error && <p style={{ color: "#b42318", fontSize: 13 }}>{error}</p>}
      </form>
    </div>
  );
}
