#!/usr/bin/env bash

# Copyright 2026 eBay Inc.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

set -euo pipefail

KIOTA_VERSION=$(kiota --version 2>/dev/null | cut -d'+' -f1)
if [ "$KIOTA_VERSION" != "1.35.0" ]; then
  echo "Error: kiota 1.35.0 required, found '${KIOTA_VERSION:-not installed}'"
  echo "See https://learn.microsoft.com/en-us/openapi/kiota/install for installation options."
  exit 1
fi

echo "Generating Communication Java SDK with Kiota..."
rm -rf src/main/java/com/ebay/communication/generated

echo "Generating FeedbackApiClient..."
kiota generate -l java -d specs/openapi/feedback.json \
  -c FeedbackApiClient -n com.ebay.communication.generated.feedback \
  -o src/main/java/com/ebay/communication/generated/feedback --ebc --co

echo "Generating MessageApiClient..."
kiota generate -l java -d specs/openapi/message.json \
  -c MessageApiClient -n com.ebay.communication.generated.message \
  -o src/main/java/com/ebay/communication/generated/message --ebc --co

echo "Generating NotificationApiClient..."
kiota generate -l java -d specs/openapi/notification.json \
  -c NotificationApiClient -n com.ebay.communication.generated.notification \
  -o src/main/java/com/ebay/communication/generated/notification --ebc --co

echo "Adding license headers to generated files..."
./add-license-headers.sh ./src

# Distribution adds or removes the Apollo and Kotlin build configuration when a family gains or
# loses GraphQL. Gradle keeps lock entries of configurations it no longer resolves, so the lock
# file is rebuilt from scratch, but only when build.gradle.kts differs from the last commit.
# A failed rebuild restores the previous lock file, so the SDK stays locked and a retry rebuilds it.
if [ -f gradle.lockfile ] && ! git diff --quiet HEAD -- build.gradle.kts 2>/dev/null; then
  echo "Rebuilding gradle.lockfile..."
  LOCKFILE_BACKUP="$(mktemp "${TMPDIR:-/tmp}/gradle.lockfile.XXXXXX")"
  cp gradle.lockfile "$LOCKFILE_BACKUP"
  trap 'mv -f "$LOCKFILE_BACKUP" gradle.lockfile; echo "Restored gradle.lockfile after a failed rebuild" >&2' EXIT
  rm gradle.lockfile
  ./gradlew --no-daemon -q dependencies --write-locks > /dev/null
  trap - EXIT
  rm -f "$LOCKFILE_BACKUP"
fi
echo "Code generation complete!"
