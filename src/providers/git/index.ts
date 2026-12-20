// The generic Git provider moved to @teamai/provider-git (#1722). This shim keeps the app's existing imports working
// until the rest of the providers move with it; `src/providers/` is the registry side allowed to reach a provider
// package until `packages/provider-definitions` exists.
export {
  GenericGitProvider,
  normalizeGitIdentity,
  provider,
  parseGenericGitRepoInput,
  parseGenericGitExistingRemote,
} from '@teamai/provider-git';
