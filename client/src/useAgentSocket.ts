import { useEffect, useRef, useState } from "react";
import type { AgentEvent, AgentInfo, WsMessage } from "./types";

const WS_URL = (import.meta.env.VITE_WS_URL as string | undefined) ?? "ws://localhost:4000/ws";

/**
 * Connects to the server's WebSocket, auto-reconnecting on drop. Maintains the
 * latest agent snapshot and a rolling buffer of recent events.
 */
export function useAgentSocket() {
  const [connected, setConnected] = useState(false);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;

    const connect = (): void => {
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;

      ws.onopen = () => setConnected(true);
      ws.onclose = () => {
        setConnected(false);
        if (!closed) retry = setTimeout(connect, 1500);
      };
      ws.onerror = () => ws.close();
      ws.onmessage = (e: MessageEvent<string>) => {
        let msg: WsMessage;
        try {
          msg = JSON.parse(e.data) as WsMessage;
        } catch {
          return;
        }
        if (msg.kind === "snapshot") {
          setAgents(msg.data.agents);
        } else if (msg.kind === "event") {
          setEvents((prev) => [msg.data, ...prev].slice(0, 300));
        }
      };
    };

    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      wsRef.current?.close();
    };
  }, []);

  return { connected, agents, events };
}
