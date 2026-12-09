// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { describeLedgerContract } from "./ledger.contract.js";

describeLedgerContract("FakeLedger", () => new FakeLedger());
