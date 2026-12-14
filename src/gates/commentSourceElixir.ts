import type { CommentSourceCanary, CommentSourceConfig } from "../config.ts";

const ELIXIR_COMMENT_SOURCE_MINIMUM_VERSION = "1.13.0";

export const ELIXIR_COMMENT_SOURCE_CANARY: CommentSourceCanary = {
  path: "canary.exs",
  content: `#!/usr/bin/env elixir
# canary own line

defmodule Canary do
  @moduledoc """
  # not a canary comment
  """

  def value do
    text = ~S(a # not a canary comment)
    text # canary trailing
  end
end
`,
  comments: [
    { line: 2, column: 1, text: "# canary own line" },
    { line: 11, column: 10, text: "# canary trailing" },
  ],
};

export const ELIXIR_COMMENT_SOURCE_SCRIPT = String.raw`version = System.version()

if Version.compare(version, "${ELIXIR_COMMENT_SOURCE_MINIMUM_VERSION}") == :lt do
  IO.puts(
    :stderr,
    "Elixir #{version} is too old: the Elixir comment source needs Code.string_to_quoted_with_comments/2, added in Elixir ${ELIXIR_COMMENT_SOURCE_MINIMUM_VERSION}"
  )

  System.halt(2)
end

defmodule SupermanElixirCommentSource do
  def json_string(value) do
    escaped =
      value
      |> String.to_charlist()
      |> Enum.map(fn char ->
        case char do
          ?" -> "\\\""
          ?\\ -> "\\\\"
          ?\n -> "\\n"
          ?\r -> "\\r"
          ?\t -> "\\t"
          char when char < 0x20 -> "\\u" <> (char |> Integer.to_string(16) |> String.downcase() |> String.pad_leading(4, "0"))
          char -> <<char::utf8>>
        end
      end)
      |> Enum.join()

    "\"" <> escaped <> "\""
  end

  def comment_json(path, %{line: line, column: column, text: text}) do
    "{\"path\":" <>
      json_string(path) <>
      ",\"line\":" <>
      Integer.to_string(line) <>
      ",\"column\":" <> Integer.to_string(column) <> ",\"text\":" <> json_string(text) <> "}"
  end

  def read_source(path) do
    case File.read(path) do
      {:ok, source} ->
        source

      {:error, reason} ->
        IO.puts(:stderr, "cannot read #{path}: #{:file.format_error(reason)}")
        System.halt(1)
    end
  end

  def comments(path, source) do
    case Code.string_to_quoted_with_comments(source, file: path) do
      {:ok, _ast, comments} ->
        for %{line: line, column: column, text: text} <- comments,
            not (line == 1 and column == 1 and String.starts_with?(text, "#!")),
            do: %{line: line, column: column, text: text}

      {:error, {meta, message, token}} ->
        IO.puts(:stderr, "#{path}:#{meta[:line]}: cannot parse Elixir source: #{message} #{inspect(token)}")
        System.halt(1)
    end
  end

  def run(paths) do
    comments = for path <- paths, comment <- comments(path, read_source(path)), do: comment_json(path, comment)
    files = paths |> Enum.map(&json_string/1) |> Enum.join(",")

    IO.puts("{\"version\":1,\"files\":[" <> files <> "],\"comments\":[" <> Enum.join(comments, ",") <> "]}")
  end
end

paths =
  case Enum.split_while(System.argv(), &(&1 != "--")) do
    {_options, ["--" | rest]} -> rest
    {all, []} -> all
  end

SupermanElixirCommentSource.run(paths)`;

export function elixirCommentSourceCommand(elixir: string = "elixir"): string[] {
  return [elixir, "-e", ELIXIR_COMMENT_SOURCE_SCRIPT];
}

export function elixirCommentSource(elixir: string = "elixir"): CommentSourceConfig {
  return { kind: "external", command: elixirCommentSourceCommand(elixir), canary: ELIXIR_COMMENT_SOURCE_CANARY };
}
