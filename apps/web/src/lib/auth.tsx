"use client";

/**
 * Wallet sign-in: the server issues a one-time message, the wallet signs it, the server
 * verifies the Ed25519 signature and returns a short-lived access token. No passwords,
 * no private keys leave the wallet. The token is kept in memory (and in sessionStorage for
 * page reloads, when available), keyed to the wallet that obtained it.
 */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import bs58 from "bs58";
import { api } from "./api";

const STORAGE_KEY = "bountymind.session";

interface Session {
  wallet: string;
  token: string;
  expiresAt: number; // ms
  demoRole?: "client" | "freelancer"; // set only for LOCAL DEMO sessions (no wallet)
}

interface AuthState {
  wallet: string | null;
  token: string | null;
  signingIn: boolean;
  error: string | null;
  /** Role of a LOCAL DEMO session (no wallet, simulated agreements only), else null. */
  demoRole: "client" | "freelancer" | null;
  signIn: () => Promise<void>;
  signInDemo: (role: "client" | "freelancer") => Promise<void>;
  signOut: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

function toMs(v: string | number): number {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? Date.now() + 30 * 60 * 1000 : t;
}

function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Session;
    return s.expiresAt > Date.now() ? s : null;
  } catch {
    return null;
  }
}

function saveSession(s: Session | null) {
  try {
    if (s) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage unavailable: in-memory only */
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const { publicKey, signMessage } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  const [session, setSession] = useState<Session | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Restore a session only for the wallet that created it (or a local demo session).
    const stored = loadSession();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync with external storage on wallet change
    setSession(stored && (stored.demoRole || stored.wallet === wallet) ? stored : null);
  }, [wallet]);

  const signIn = useCallback(async () => {
    if (!wallet) {
      setError("Connect a Solana wallet first.");
      return;
    }
    if (!signMessage) {
      setError("This wallet does not support message signing.");
      return;
    }
    setSigningIn(true);
    setError(null);
    try {
      const { message } = await api.nonce(wallet);
      const signature = await signMessage(new TextEncoder().encode(message));
      const res = await api.verify(wallet, message, bs58.encode(signature));
      const s = { wallet, token: res.access_token, expiresAt: toMs(res.expires_at) };
      setSession(s);
      saveSession(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSigningIn(false);
    }
  }, [wallet, signMessage]);

  const signInDemo = useCallback(async (role: "client" | "freelancer") => {
    setSigningIn(true);
    setError(null);
    try {
      const res = await api.demoLogin(role);
      const s: Session = { wallet: res.wallet, token: res.access_token, expiresAt: toMs(res.expires_at), demoRole: role };
      setSession(s);
      saveSession(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSigningIn(false);
    }
  }, []);

  const signOut = useCallback(() => {
    setSession(null);
    saveSession(null);
  }, []);

  // Drop the session when it expires (the backend also rejects expired tokens).
  useEffect(() => {
    if (!session) return;
    const t = setTimeout(() => {
      setSession(null);
      saveSession(null);
    }, Math.max(0, session.expiresAt - Date.now()));
    return () => clearTimeout(t);
  }, [session]);

  // A demo session carries its own placeholder identity; a wallet session must match the wallet.
  const valid = session && (session.demoRole || session.wallet === wallet) ? session : null;
  const identity = valid?.demoRole ? valid.wallet : wallet;

  return (
    <AuthContext.Provider
      value={{
        wallet: identity,
        token: valid?.token ?? null,
        signingIn,
        error,
        demoRole: valid?.demoRole ?? null,
        signIn,
        signInDemo,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
