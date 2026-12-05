import { describe, expect, it } from 'vitest';
import { PresenceTracker } from '../src/modules/realtime/index.js';

describe('présence (CHAT-02)', () => {
  it("passe en ligne à la première connexion et hors ligne à la dernière", () => {
    const presence = new PresenceTracker();

    expect(presence.connect('alice')).toBe(true);
    expect(presence.connect('alice')).toBe(false); // second onglet
    expect(presence.isOnline('alice')).toBe(true);

    expect(presence.disconnect('alice')).toBe(false); // il reste un onglet
    expect(presence.isOnline('alice')).toBe(true);
    expect(presence.disconnect('alice')).toBe(true);
    expect(presence.isOnline('alice')).toBe(false);
  });

  it("ignore une déconnexion inconnue", () => {
    const presence = new PresenceTracker();
    expect(presence.disconnect('bob')).toBe(false);
    expect(presence.isOnline('bob')).toBe(false);
  });
});
