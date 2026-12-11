# -*- coding: utf-8 -*-
"""Runtime defaults that must be applied before LiteLLM is imported.

LiteLLM fetches ``model_prices_and_context_window.json`` from GitHub during
``import litellm`` when this switch is unset. That is a synchronous HTTPS
request with a 5s timeout, so every process start pays it and offline
deployments block until timeout. The bundled local cost map is good enough for
routing and usage accounting; operators that need the newest prices can opt
back into the remote map with ``LITELLM_LOCAL_MODEL_COST_MAP=False``.
"""

from __future__ import annotations

import os

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
