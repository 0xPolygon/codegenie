import type { ReviewPacket } from "../types.js";

export function packetHasRepositoryTools(packet: Pick<ReviewPacket, "toolBudget">): boolean {
  return packet.toolBudget.maxInvestigationRounds > 0;
}
