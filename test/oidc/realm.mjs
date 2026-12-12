// Keycloak realm for the OIDC integration test (test/oidc/keycloak.sh).
// Built at test time so passwords and client secrets are random per run.
//
// - client "pdb": confidential, standard flow only, PKCE S256, group mapper with full
//   path ON + realm-role + client-role mappers, all "Add to ID token" (OIDC_AUTHZ=claims).
// - client "proton-drive-backup": the owner's production setup, one to one:
//   confidential, standard flow only, PKCE S256, exact redirect URI and exact
//   post-logout URI `${app}/login`; top-level group "proton-backup_users" with a Group
//   Membership mapper (claim `groups`, full path OFF, ID token + access token +
//   userinfo); the group holds the client role `access`; a copied browser flow whose
//   conditional sub-flow ("Condition - user role" proton-drive-backup.access, negated →
//   "Deny access") is this client's browser-flow override (OIDC_AUTHZ=idp, plus
//   OIDC_ALLOWED_GROUPS=proton-backup_users in the app).
// - users: alice (groups backup-admins and proton-backup_users), bob (group others,
//   realm role pdb-user, client role pdb/access), carol (nothing).

const FLOW_ID = '7d1f3c1e-5a3b-4c1d-9a51-2c8b5f0e9a01';

const mappers = (clientId, fullPath) => [
  {
    name: 'groups',
    protocol: 'openid-connect',
    protocolMapper: 'oidc-group-membership-mapper',
    config: { 'claim.name': 'groups', 'full.path': String(fullPath), 'id.token.claim': 'true', 'access.token.claim': 'true', 'userinfo.token.claim': 'true' },
  },
  {
    name: 'realm roles in ID token',
    protocol: 'openid-connect',
    protocolMapper: 'oidc-usermodel-realm-role-mapper',
    config: { 'claim.name': 'realm_access.roles', multivalued: 'true', 'jsonType.label': 'String', 'id.token.claim': 'true', 'access.token.claim': 'true' },
  },
  {
    name: 'client roles in ID token',
    protocol: 'openid-connect',
    protocolMapper: 'oidc-usermodel-client-role-mapper',
    config: {
      'claim.name': 'resource_access.${client_id}.roles',
      'usermodel.clientRoleMapping.clientId': clientId,
      multivalued: 'true',
      'jsonType.label': 'String',
      'id.token.claim': 'true',
      'access.token.claim': 'true',
    },
  },
];

const client = (clientId, secret, app, fullPath, extra = {}) => ({
  clientId,
  enabled: true,
  protocol: 'openid-connect',
  publicClient: false,
  clientAuthenticatorType: 'client-secret',
  secret,
  standardFlowEnabled: true,
  implicitFlowEnabled: false,
  directAccessGrantsEnabled: false,
  serviceAccountsEnabled: false,
  frontchannelLogout: false,
  redirectUris: [`${app}/api/auth/oidc/callback`],
  webOrigins: [app],
  // exact, no wildcard (as in the owner's setup)
  attributes: { 'post.logout.redirect.uris': `${app}/login`, 'pkce.code.challenge.method': 'S256' },
  protocolMappers: mappers(clientId, fullPath),
  ...extra,
});

const user = (username, first, password, extra) => ({
  username,
  enabled: true,
  email: `${username}@example.test`,
  emailVerified: true,
  firstName: first,
  lastName: 'Test',
  credentials: [{ type: 'password', value: password, temporary: false }],
  ...extra,
});

export function buildRealm({ app, secret, secretIdp, passwords }) {
  return {
    realm: 'pdb-test',
    enabled: true,
    sslRequired: 'none',
    accessTokenLifespan: 300,
    ssoSessionIdleTimeout: 1800,
    ssoSessionMaxLifespan: 36000,
    roles: {
      realm: [{ name: 'pdb-user' }],
      client: { pdb: [{ name: 'access' }], 'proton-drive-backup': [{ name: 'access' }] },
    },
    groups: [{ name: 'backup-admins' }, { name: 'proton-backup_users', clientRoles: { 'proton-drive-backup': ['access'] } }, { name: 'others' }],
    users: [
      user('alice', 'Alice', passwords.alice, { groups: ['/backup-admins', '/proton-backup_users'] }),
      user('bob', 'Bob', passwords.bob, { groups: ['/others'], realmRoles: ['pdb-user', 'default-roles-pdb-test'], clientRoles: { pdb: ['access'] } }),
      user('carol', 'Carol', passwords.carol, {}),
    ],
    clients: [
      client('pdb', secret, app, true),
      client('proton-drive-backup', secretIdp, app, false, { authenticationFlowBindingOverrides: { browser: FLOW_ID } }),
    ],
    authenticatorConfig: [{ alias: 'pdb-not-member', config: { condUserRole: 'proton-drive-backup.access', negate: 'true' } }],
    authenticationFlows: [
      {
        id: FLOW_ID,
        alias: 'pdb-browser',
        description: 'Browser flow that denies users without the client role proton-drive-backup/access',
        providerId: 'basic-flow',
        topLevel: true,
        builtIn: false,
        authenticationExecutions: [
          { flowAlias: 'pdb-browser-authenticate', requirement: 'REQUIRED', priority: 10, autheticatorFlow: true, userSetupAllowed: false },
          { flowAlias: 'pdb-browser-deny-non-members', requirement: 'CONDITIONAL', priority: 20, autheticatorFlow: true, userSetupAllowed: false },
        ],
      },
      {
        alias: 'pdb-browser-authenticate',
        providerId: 'basic-flow',
        topLevel: false,
        builtIn: false,
        authenticationExecutions: [
          { authenticator: 'auth-cookie', requirement: 'ALTERNATIVE', priority: 10, autheticatorFlow: false, userSetupAllowed: false },
          { flowAlias: 'pdb-browser-forms', requirement: 'ALTERNATIVE', priority: 20, autheticatorFlow: true, userSetupAllowed: false },
        ],
      },
      {
        alias: 'pdb-browser-forms',
        providerId: 'basic-flow',
        topLevel: false,
        builtIn: false,
        authenticationExecutions: [{ authenticator: 'auth-username-password-form', requirement: 'REQUIRED', priority: 10, autheticatorFlow: false, userSetupAllowed: false }],
      },
      {
        alias: 'pdb-browser-deny-non-members',
        providerId: 'basic-flow',
        topLevel: false,
        builtIn: false,
        authenticationExecutions: [
          { authenticator: 'conditional-user-role', authenticatorConfig: 'pdb-not-member', requirement: 'REQUIRED', priority: 10, autheticatorFlow: false, userSetupAllowed: false },
          { authenticator: 'deny-access-authenticator', requirement: 'REQUIRED', priority: 20, autheticatorFlow: false, userSetupAllowed: false },
        ],
      },
    ],
  };
}
