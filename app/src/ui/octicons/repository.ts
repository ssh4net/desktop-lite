import * as octicons from '../octicons/octicons.generated'
import { OcticonSymbolVariant } from './octicons.generated'
import { Repository } from '../../models/repository'
import { CloningRepository } from '../../models/cloning-repository'
import { getRepositoryGitLabRemote } from '../../lib/gitlab'

/** Simplified GitLab tanuki mark sized to a 16x16 Octicon viewBox. */
const gitLabIcon: OcticonSymbolVariant = {
  w: 16,
  h: 16,
  p: [
    'M15.46 9.57L14.57 6.84L12.82 1.45C12.73 1.18 12.34 1.18 12.25 1.45L10.5 6.84H5.5L3.75 1.45C3.66 1.18 3.27 1.18 3.18 1.45L1.43 6.84L0.54 9.57C0.46 9.82 0.55 10.09 0.76 10.25L8 15.5L15.24 10.25C15.45 10.09 15.54 9.82 15.46 9.57Z',
  ],
}

/**
 * Determine the octicon to display for a given repository.
 */
export function iconForRepository(repository: Repository | CloningRepository) {
  if (repository instanceof CloningRepository) {
    return octicons.desktopDownload
  }

  if (repository.missing) {
    return octicons.alert
  }

  const gitHubRepo = repository.gitHubRepository
  if (!gitHubRepo) {
    if (getRepositoryGitLabRemote(repository.path) !== null) {
      return gitLabIcon
    }
    return octicons.deviceDesktop
  }

  if (gitHubRepo.isPrivate) {
    return octicons.lock
  }
  if (gitHubRepo.fork) {
    return octicons.repoForked
  }

  return octicons.repo
}
