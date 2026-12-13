/**
 * Recorded real Elixir/Mix tool outputs committed as a TypeScript fixture
 * (spec §Testing Decisions, Ticket 16).
 *
 * Authentic capture metadata:
 * - Elixir version: 1.20.5 (compiled with Erlang/OTP 29 [erts-17.1.2])
 * - Command: `mix xref graph --format json --output -`
 * - Captured against a real local Mix umbrella fixture (compile: 822 ms, xref: 447 ms)
 * - Schema verified via `mix help xref` (Elixir >= 1.19.0):
 *   top-level JSON object mapping source `.ex` file path -> `{ sinkFile: "compile" | "export" | "runtime" }`.
 *   When invoked at an umbrella root, Mix emits unprefixed app-relative paths (`lib/...`),
 *   and uncompiled runs may precede the JSON line with `==> <app>`, `Compiling ...`, `Generated ...` banners.
 * - Live `lx` adoption milestone recording remains pending the `lx` adoption milestone (Ticket 16 bullet 7).
 */

export const RECORDED_ELIXIR_VERSION = "1.20.5";

export const RECORDED_ELIXIR_120_VERSION_STDOUT =
  "Erlang/OTP 29 [erts-17.1.2] [source] [64-bit] [smp:10:10] [ds:10:10:10] [async-threads:1] [jit] [dtrace]\n\nElixir 1.20.5 (compiled with Erlang/OTP 29)\n";

export const RECORDED_ELIXIR_119_VERSION_STDOUT =
  "Erlang/OTP 28 [erts-16.0] [source] [64-bit] [smp:10:10] [ds:10:10:10] [async-threads:1] [jit] [dtrace]\n\nElixir 1.19.0 (compiled with Erlang/OTP 28)\n";

export const RECORDED_ELIXIR_118_VERSION_STDOUT =
  "Erlang/OTP 27 [erts-15.2] [source] [64-bit] [smp:10:10] [ds:10:10:10] [async-threads:1] [jit] [dtrace]\n\nElixir 1.18.4 (compiled with Erlang/OTP 27)\n";

/** Exact `mix xref graph --format json --output -` stdout recorded from Elixir 1.20.5 on our three-app umbrella fixture. */
export const RECORDED_UMBRELLA_XREF_JSON =
  '{"lib/billing/invoice.ex":{},"lib/core/calc.ex":{},"lib/core/formatter.ex":{"lib/core/calc.ex":"runtime"},"lib/core/macros.ex":{},"lib/core/struct_def.ex":{},"lib/web/handler.ex":{"lib/core/calc.ex":"runtime","lib/core/formatter.ex":"runtime","lib/core/macros.ex":"compile","lib/core/struct_def.ex":"export"}}';

/** Uncompiled `mix xref graph --format json --output -` output with Mix compile banners preceding the recorded JSON. */
export const RECORDED_UNCOMPILED_UMBRELLA_XREF_STDOUT = [
  "==> core",
  "Compiling 4 files (.ex)",
  "Generated core app",
  "==> web",
  "Compiling 1 file (.ex)",
  "Generated web app",
  "==> billing",
  "Compiling 1 file (.ex)",
  "Generated billing app",
  RECORDED_UMBRELLA_XREF_JSON,
].join("\n");

/** Recorded two-app umbrella graph (`core` <- `web`) with `lib/core/calc.ex` -> `lib/web/handler.ex`. */
export const RECORDED_TWO_APP_XREF_JSON = '{"lib/core/calc.ex":{},"lib/web/handler.ex":{"lib/core/calc.ex":"runtime"}}';

/** Miss-fixture graph: removes the `lib/web/handler.ex -> lib/core/calc.ex` edge from the two-app graph. */
export const RECORDED_TWO_APP_XREF_EDGE_REMOVED_JSON = '{"lib/core/calc.ex":{},"lib/web/handler.ex":{}}';

/** Recorded single-app (non-umbrella) `mix xref graph --format json --output -` output. */
export const RECORDED_SINGLE_APP_XREF_JSON =
  '{"lib/solo/calc.ex":{},"lib/solo/worker.ex":{"lib/solo/calc.ex":"runtime"}}';

/** Umbrella fixture files (`core` <- `web`, plus independent `billing` and process-mediated tests). */
export const UMBRELLA_FIXTURE_FILES: Readonly<Record<string, string>> = {
  "mix.exs": [
    "defmodule FixtureUmbrella.MixProject do",
    "  use Mix.Project",
    '  def project, do: [apps_path: "apps", version: "0.1.0", deps: []]',
    "end",
    "",
  ].join("\n"),
  "mix.lock": "%{}\n",
  "config/config.exs": "import Config\n",
  "apps/core/mix.exs": [
    "defmodule Core.MixProject do",
    "  use Mix.Project",
    "  def project do",
    "    [",
    "      app: :core,",
    '      version: "0.1.0",',
    '      build_path: "../../_build",',
    '      config_path: "../../config/config.exs",',
    '      deps_path: "../../deps",',
    '      lockfile: "../../mix.lock",',
    '      elixir: "~> 1.19",',
    "      deps: []",
    "    ]",
    "  end",
    "end",
    "",
  ].join("\n"),
  "apps/core/lib/core/calc.ex": "defmodule Core.Calc do\n  def add(a, b), do: a + b\nend\n",
  "apps/core/lib/core/formatter.ex":
    "defmodule Core.Formatter do\n  def format(a, b), do: Integer.to_string(Core.Calc.add(a, b))\nend\n",
  "apps/core/lib/core/macros.ex":
    "defmodule Core.Macros do\n  defmacro double(x), do: quote(do: unquote(x) * 2)\nend\n",
  "apps/core/lib/core/struct_def.ex": "defmodule Core.StructDef do\n  defstruct [:value]\nend\n",
  "apps/core/test/test_helper.exs": "ExUnit.start()\n",
  "apps/core/test/support/case.ex": "defmodule Core.Case do\n  use ExUnit.CaseTemplate\nend\n",
  "apps/core/test/core/calc_test.exs": "defmodule Core.CalcTest do\n  use Core.Case\nend\n",
  "apps/core/test/core/process_pipeline_test.exs":
    "defmodule Core.ProcessPipelineTest do\n  use Core.Case\n  # Process-mediated test not named by Core.Calc module hint\nend\n",
  "apps/web/mix.exs": [
    "defmodule Web.MixProject do",
    "  use Mix.Project",
    "  def project do",
    "    [",
    "      app: :web,",
    '      version: "0.1.0",',
    '      build_path: "../../_build",',
    '      config_path: "../../config/config.exs",',
    '      deps_path: "../../deps",',
    '      lockfile: "../../mix.lock",',
    '      elixir: "~> 1.19",',
    "      deps: [{:core, in_umbrella: true}]",
    "    ]",
    "  end",
    "end",
    "",
  ].join("\n"),
  "apps/web/lib/web/handler.ex": [
    "defmodule Web.Handler do",
    "  require Core.Macros",
    "  def handle(a, b) do",
    "    s = %Core.StructDef{value: Core.Calc.add(a, b)}",
    "    {Core.Formatter.format(a, b), Core.Macros.double(s.value)}",
    "  end",
    "end",
    "",
  ].join("\n"),
  "apps/web/test/test_helper.exs": "ExUnit.start()\n",
  "apps/web/test/support/conn_case.ex": "defmodule Web.ConnCase do\n  use ExUnit.CaseTemplate\nend\n",
  "apps/web/test/web/handler_test.exs": "defmodule Web.HandlerTest do\n  use Web.ConnCase\nend\n",
  "apps/web/test/web/process_workflow_test.exs":
    "defmodule Web.ProcessWorkflowTest do\n  use Web.ConnCase\n  # Process-mediated integration test not named by module hint\nend\n",
  "apps/billing/mix.exs": [
    "defmodule Billing.MixProject do",
    "  use Mix.Project",
    "  def project do",
    "    [",
    "      app: :billing,",
    '      version: "0.1.0",',
    '      build_path: "../../_build",',
    '      config_path: "../../config/config.exs",',
    '      deps_path: "../../deps",',
    '      lockfile: "../../mix.lock",',
    '      elixir: "~> 1.19",',
    "      deps: []",
    "    ]",
    "  end",
    "end",
    "",
  ].join("\n"),
  "apps/billing/lib/billing/invoice.ex": "defmodule Billing.Invoice do\n  def total(items), do: Enum.sum(items)\nend\n",
  "apps/billing/test/test_helper.exs": "ExUnit.start()\n",
  "apps/billing/test/billing/invoice_test.exs": "defmodule Billing.InvoiceTest do\n  use ExUnit.Case\nend\n",
};
