// [CHAT-02] Présence : qui a au moins une connexion Socket.IO ouverte.
//
// Compteur en mémoire, par utilisateur (plusieurs onglets ou appareils = plusieurs connexions).
// Le backend tourne en un seul processus (une VM APP, sans Redis) : un compteur en mémoire suffit.

export class PresenceTracker {
  private readonly connections = new Map<string, number>();

  /** Enregistre une connexion. Vrai si c'est la première : l'utilisateur vient de passer en ligne. */
  connect(userId: string): boolean {
    const count = this.connections.get(userId) ?? 0;
    this.connections.set(userId, count + 1);
    return count === 0;
  }

  /** Retire une connexion. Vrai si c'était la dernière : l'utilisateur vient de passer hors ligne. */
  disconnect(userId: string): boolean {
    const count = this.connections.get(userId) ?? 0;
    if (count <= 1) {
      this.connections.delete(userId);
      return count === 1;
    }
    this.connections.set(userId, count - 1);
    return false;
  }

  isOnline(userId: string): boolean {
    return this.connections.has(userId);
  }
}
