terraform {
  required_version = ">= 1.11.0"

  backend "local" {}

  required_providers {
    restapi = {
      source  = "Mastercard/restapi"
      version = "3.0.0"
    }
  }
}

variable "github_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "keep_update_restriction" {
  description = "Keep the existing update restriction while adopting the ruleset and adding strict status checks."
  type        = bool
  default     = false
}

provider "restapi" {
  uri                  = "https://api.github.com"
  bearer_token         = var.github_token
  write_returns_object = true

  headers = {
    Accept               = "application/vnd.github+json"
    X-GitHub-Api-Version = "2022-11-28"
  }
}

locals {
  rulesets = "/repos/oorabona/node-liblzma/rulesets"
  original = jsondecode(file("${path.module}/master-cicd-allow.json"))
}

# Keep GitHub rule fields that the native provider does not yet support.
import {
  to = restapi_object.master_cicd_allow
  id = "/repos/oorabona/node-liblzma/rulesets/13881243"
}

resource "restapi_object" "master_cicd_allow" {
  depends_on              = [restapi_object.checked_master]
  path                    = local.rulesets
  ignore_server_additions = true
  data = jsonencode(merge(local.original, {
    rules = [for rule in local.original.rules : rule if var.keep_update_restriction || rule.type != "update"]
  }))

  lifecycle {
    prevent_destroy = true
  }
}

resource "restapi_object" "checked_master" {
  path                    = local.rulesets
  ignore_server_additions = true
  data = jsonencode({
    name          = "Checked master"
    target        = local.original.target
    enforcement   = local.original.enforcement
    conditions    = local.original.conditions
    bypass_actors = local.original.bypass_actors
    rules = [{
      type = "required_status_checks"
      parameters = {
        do_not_enforce_on_create             = false
        strict_required_status_checks_policy = true
        required_status_checks = [{
          context        = "Dependency Policy"
          integration_id = 15368
        }]
      }
    }]
  })

  lifecycle {
    prevent_destroy = true
  }
}
