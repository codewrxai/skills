'use strict';

/**
 * The AWS regions known by name: the exporter's list plus the regions opened since. Compared on 2026-12-22 with the
 * region data in the AWS SDK (`botocore/data/partitions.json`). Regions on another domain than amazonaws.com (China, the
 * European Sovereign Cloud) are left out; they are reached with `--endpoint`.
 */
const AWS_REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'us-gov-east-1', 'us-gov-west-1',
  'af-south-1',
  'ap-east-1', 'ap-east-2',
  'ap-south-1', 'ap-south-2',
  'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3',
  'ap-southeast-1', 'ap-southeast-2', 'ap-southeast-3', 'ap-southeast-4', 'ap-southeast-5', 'ap-southeast-6', 'ap-southeast-7',
  'ca-central-1', 'ca-west-1',
  'eu-central-1', 'eu-central-2',
  'eu-north-1',
  'eu-south-1', 'eu-south-2',
  'eu-west-1', 'eu-west-2', 'eu-west-3',
  'il-central-1',
  'me-central-1', 'me-south-1', 'me-west-1',
  'mx-central-1',
  'sa-east-1', 'sa-west-1',
];

/** What a region of an S3-compatible service may look like, e.g. `auto`. It ends up in a signed request header. */
const CUSTOM_REGION_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * The form of a region on amazonaws.com, for regions newer than the list. China (`cn-`), the European Sovereign Cloud
 * (`eusc-de-`) and the isolated US regions (`us-iso-`) do not match: their addresses are on other domains.
 */
const AWS_REGION_PATTERN = /^(?!cn-)[a-z]{2}(-gov)?-[a-z]+-\d{1,2}$/;

/**
 * Reduces a region name to letters and digits, which makes `us-east-1` and the exporter's `USEast1` the same text.
 * @param {string} regionName
 * @returns {string}
 */
function comparableName(regionName) {
  return regionName.toLowerCase().replace(/-/g, '');
}

/** AWS region codes by their comparable name. */
const REGIONS_BY_COMPARABLE_NAME = new Map(AWS_REGIONS.map((region) => [comparableName(region), region]));

/**
 * Turns a region as people write it into the code AWS uses.
 * @param {string} regionName - `us-east-1` or the exporter's `USEast1`.
 * @param {{ allowCustom?: boolean }} [options] - `allowCustom`: accept any other plain word, for a custom endpoint.
 *   Without it, a name that is not in the list must have the form of an AWS region.
 * @returns {string|null} The region code; null when the name cannot be used.
 */
function resolveRegion(regionName, { allowCustom = false } = {}) {
  const trimmedName = regionName.trim();
  const knownRegion = REGIONS_BY_COMPARABLE_NAME.get(comparableName(trimmedName));
  if (knownRegion) return knownRegion;
  if (allowCustom) return CUSTOM_REGION_PATTERN.test(trimmedName) ? trimmedName : null;
  const regionCode = trimmedName.toLowerCase();
  return AWS_REGION_PATTERN.test(regionCode) ? regionCode : null;
}

/**
 * Tells a region of the list from one that only has the right form.
 * @param {string} region - A region code, as {@link resolveRegion} returns it.
 * @returns {boolean}
 */
function isKnownRegion(region) {
  return AWS_REGIONS.includes(region);
}

module.exports = { AWS_REGIONS, isKnownRegion, resolveRegion };
