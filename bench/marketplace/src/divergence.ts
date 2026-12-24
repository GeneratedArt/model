/** What each problem means and how a person clears it. No recovery step is carried out here. */
export const DIVERGENCES = {
  release_absent: [
    "No release evidence links this artwork to a reviewed source.",
    "Collect the review, validation, tag and publication evidence.",
  ],
  release_not_verified: [
    "The release evidence is incomplete or shows a failed step.",
    "Open the release trace, then supply or correct the steps it lists.",
  ],
  release_altered: [
    "The release evidence does not match its own digest.",
    "Trace the release again from the stored evidence.",
  ],
  release_differs: [
    "The release evidence is for another repository, tag or bundle than the approved terms.",
    "Approve the new release as a new version, or restore the approved one.",
  ],
  artifact_absent: [
    "The artwork's stored bytes have not been checked.",
    "Run the artifact check against the approved bundle.",
  ],
  artifact_differs: [
    "The stored artwork is not the approved bundle.",
    "Restore the approved bytes, or approve the new bundle as a new version.",
  ],
  artwork_unavailable: [
    "No provider returned the artwork's bytes.",
    "Restore the bundle from the approved archive after checking that it is not revoked.",
  ],
  artwork_broken: [
    "The bundle does not resolve to a working page with its files.",
    "Rebuild the bundle as a directory and have it reviewed again.",
  ],
  metadata_broken: [
    "The token's metadata is absent or does not match this token and release.",
    "Publish corrected metadata before the contract's metadata is finalised.",
  ],
  rights_denied: [
    "The rights review denied this artwork.",
    "Stop every use. Only a new rights decision can change this.",
  ],
  metadata_not_checked: [
    "The artifact check did not cover this token's metadata.",
    "Run the artifact check again and include this token.",
  ],
  metadata_not_on_contract: [
    "The contract serves other metadata, or another renderer, than the ones that were checked.",
    "Check the metadata CID and renderer that the contract names now.",
  ],
  metadata_unconfirmed: [
    "The metadata was checked against a token hash that the ledger does not confirm.",
    "Resolve the token's hash from the ledger, then compare it with the artifact check.",
  ],
  artwork_unread: [
    "The artwork holds code or markup that the dependency scan cannot read, so a missing file may be hidden.",
    "Have a named person load the artwork, watch every request and record a load check for this bundle.",
  ],
  contract_stale: [
    "The contract was read before the last indexed block. Its price, metadata or renderer may differ now.",
    "Read the contract's public fields again at the last indexed block.",
  ],
  contract_absent: [
    "The project's contract has not been read.",
    "Read the contract's public fields at a known block.",
  ],
  contract_differs: [
    "The contract's project, artist, size, royalty or bundle differs from the approved terms.",
    "Stop offering this contract. The fields cannot be changed after deployment.",
  ],
  contract_not_indexed: [
    "The contract was not created by the known factory in the indexed history.",
    "Check the address and replay the factory's events.",
  ],
  price_differs: [
    "The contract's price is not the approved price.",
    "Stop offering this contract. The price cannot be changed after deployment.",
  ],
  chain_differs: [
    "The evidence comes from another chain than the approved terms.",
    "Collect the evidence again on the approved chain.",
  ],
  index_absent: ["No ledger history is available.", "Replay the project's events."],
  index_unconfirmed: [
    "The ledger facts are not final yet.",
    "Wait for finality evidence for the block, then check again.",
  ],
  finality_conflict: [
    "The finality evidence does not match the indexed history.",
    "Replay from the last shared block and collect finality evidence again.",
  ],
  sold_out: ["Every edition has been minted.", "None. Supply is fixed by the contract."],
  supply_exceeded: [
    "More tokens are indexed than the edition allows.",
    "Rebuild the index from a clean replay and review the contract.",
  ],
  token_absent: [
    "The token is not in the indexed history.",
    "Check the token ID and replay the project's events.",
  ],
  token_hash_unresolved: [
    "The token's hash is not known, so its image cannot be determined.",
    "Read the Minted event or the contract's token hash.",
  ],
  token_hash_conflict: [
    "The event and the contract read give different token hashes.",
    "Replay the block and repeat the read before using either value.",
  ],
  render_absent: [
    "There is no render receipt for this token.",
    "Render the token in the approved environment and record the receipt.",
  ],
  render_differs: [
    "The render receipt failed or belongs to another bundle or token.",
    "Render again from the approved bundle and this token's hash.",
  ],
  grant_absent: [
    "No grant covers this use. Owning the token does not provide one.",
    "Ask the rights holder for a grant that names this use.",
  ],
  grant_expired: ["The grant for this use has ended or has not started.", "Obtain a new grant."],
  grant_revoked: ["The grant for this use was withdrawn.", "Stop this use."],
  request_absent: ["Nobody has requested a physical edition.", "None is needed."],
  request_conflict: [
    "There is more than one different request for this token.",
    "Ask the current owner which request stands.",
  ],
  request_unsigned: [
    "The request does not carry a verified signature from the collector.",
    "Ask the collector to sign the request with their own wallet.",
  ],
  request_block_orphaned: [
    "The request relied on a block that is no longer part of the chain.",
    "Check ownership again and ask the owner to confirm.",
  ],
  requester_not_owner: [
    "The requester does not own the token on the ledger.",
    "Decline the request. Rebuild the cache if it names the requester as owner.",
  ],
  owner_changed_since_request: [
    "The token was transferred after the request.",
    "Ask the current owner whether they want a physical edition.",
  ],
  cache_differs: [
    "The D1 cache disagrees with the ledger.",
    "Rebuild the cached rows from the event history.",
  ],
} as const satisfies Record<string, readonly [explanation: string, recovery: string]>;

export type DivergenceCode = keyof typeof DIVERGENCES;
