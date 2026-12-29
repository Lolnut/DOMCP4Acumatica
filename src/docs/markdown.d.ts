// Copyright 2026 Hall Boys, Inc.
// Modified for the DOMCP4Acumatica fork.
// SPDX-License-Identifier: Apache-2.0

// Allow importing .md files as text modules (esbuild text loader)
declare module "*.md" {
  const content: string;
  export default content;
}
