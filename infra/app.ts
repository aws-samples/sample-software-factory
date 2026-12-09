// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App } from "aws-cdk-lib";
import { FactoryStack } from "./factory-stack.js";

const app = new App();
// us-west-2 per the spec in #1. The account comes from the deploying human's own --profile.
const env = { region: "us-west-2", ...(process.env.CDK_DEFAULT_ACCOUNT ? { account: process.env.CDK_DEFAULT_ACCOUNT } : {}) };
new FactoryStack(app, "SoftwareFactory", { env });
