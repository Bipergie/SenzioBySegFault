import { describe, expect, it } from 'vitest';
import { canManageGroup, canPost, canRead, isGroupOwner, type ConversationAccess } from '../src/modules/rooms/index.js';

const privateAccess: ConversationAccess = {
  conversationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  type: 'privee',
  role: null,
  archived: false,
};

describe('décisions ACL locales', () => {
  it.each([
    { scenario: 'accès refusé', access: null, lecture: false, publication: false },
    { scenario: 'conversation active', access: privateAccess, lecture: true, publication: true },
    { scenario: 'conversation archivée', access: { ...privateAccess, archived: true }, lecture: true, publication: false },
  ])('lecture et publication en cas de $scenario', ({ access, lecture, publication }) => {
    expect(canRead(access)).toBe(lecture);
    expect(canPost(access)).toBe(publication);
  });

  it.each([
    { role: 'proprietaire', gestion: true, transfert: true },
    { role: 'admin', gestion: true, transfert: false },
    { role: 'membre', gestion: false, transfert: false },
  ] as const)('le rôle $role a les droits de gestion et de transfert prévus', ({ role, gestion, transfert }) => {
    const access: ConversationAccess = { ...privateAccess, type: 'groupe', role };
    expect(canManageGroup(access)).toBe(gestion);
    expect(isGroupOwner(access)).toBe(transfert);
  });

  it('refuse la gestion et le transfert hors groupe ou sans accès', () => {
    for (const access of [privateAccess, null]) {
      expect(canManageGroup(access)).toBe(false);
      expect(isGroupOwner(access)).toBe(false);
    }
  });
});
