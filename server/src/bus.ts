import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import type { AgentEvent, AgentSnapshot, WsMessage } from "./types.js";

/**
 * Central hub. Every feed publishes into the bus; the bus fans out to all
 * connected WebSocket clients and keeps a small replay buffer so a browser that
 * connects late still sees recent activity and the last known agent snapshot.
 */
class Bus extends EventEmitter {
  private clients = new Set<WebSocket>();
  private history: AgentEvent[] = [];
  private lastSnapshot: AgentSnapshot | null = null;
  private readonly maxHistory = 200;

  addClient(ws: WebSocket): void {
    this.clients.add(ws);
    if (this.lastSnapshot) {
      this.sendTo(ws, { kind: "snapshot", data: this.lastSnapshot });
    }
    for (const ev of this.history) {
      this.sendTo(ws, { kind: "event", data: ev });
    }
  }

  removeClient(ws: WebSocket): void {
    this.clients.delete(ws);
  }

  publish(ev: AgentEvent): void {
    this.history.push(ev);
    if (this.history.length > this.maxHistory) this.history.shift();
    this.emit("event", ev);
    this.broadcast({ kind: "event", data: ev });
  }

  publishSnapshot(snapshot: AgentSnapshot): void {
    this.lastSnapshot = snapshot;
    this.emit("snapshot", snapshot);
    this.broadcast({ kind: "snapshot", data: snapshot });
  }

  private broadcast(msg: WsMessage): void {
    const json = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) ws.send(json);
    }
  }

  private sendTo(ws: WebSocket, msg: WsMessage): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }
}

export const bus = new Bus();
