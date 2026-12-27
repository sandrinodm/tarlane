export { mutateNpmDistTag, NpmDistTagError } from './dist-tags.ts';
export { packageFieldsFromManifest, replacementPackageFields } from './package-metadata.ts';
export {
  isRevisionConflict,
  nextMetadataRevision,
  nextRevisionInPlace,
  revisionForVisibility,
  revisionGuard,
} from './revisions.ts';
export { reindexNpmPackage } from './search-index.ts';
