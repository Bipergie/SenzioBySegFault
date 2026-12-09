import { Ajv } from 'ajv';
import ajvFormats from 'ajv-formats';

// Validateur strict pour les corps JSON. Celui de Fastify convertit les types (titre: 123 devient "123")
// et supprime les champs inconnus au lieu de les refuser : le contrat OpenAPI, lui, les rejette.
// Les query strings gardent le validateur de Fastify, qui doit convertir "50" en nombre.
// (ajv-formats est un module CommonJS : sa fonction est l'export par défaut à l'exécution.)
const addFormats = ajvFormats as unknown as typeof ajvFormats.default;
export const strictAjv = new Ajv({ coerceTypes: false, removeAdditional: false, useDefaults: false, allErrors: false });
addFormats(strictAjv);
