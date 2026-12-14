import type { CommentSourceCanary, CommentSourceConfig } from "../config.ts";

export const HASKELL_COMMENT_SOURCE_CANARY: CommentSourceCanary = {
  path: "canary.hs",
  content: `#!/usr/bin/env runghc
-- canary own line
module Canary where

text :: String
text = "-- not a canary comment"

char :: Char
char = '-'

{- canary block -}
value :: Int
value = 1 -- canary trailing

-- | canary haddock
haddock :: Int
haddock = 2
`,
  comments: [
    { line: 2, column: 1, text: "-- canary own line" },
    { line: 11, column: 1, text: "{- canary block -}" },
    { line: 13, column: 11, text: "-- canary trailing" },
    { line: 15, column: 1, text: "-- | canary haddock" },
  ],
};

export const HASKELL_COMMENT_SOURCE_SCRIPT = String.raw`GHC.runGhc Nothing (do
  dflags0 <- GHC.getSessionDynFlags
  let dflags = GHC.Driver.Session.xopt_set (GHC.Driver.Session.xopt_set dflags0 GHC.LanguageExtensions.Type.QuasiQuotes) GHC.LanguageExtensions.Type.TemplateHaskell
      opts = GHC.Driver.Config.Parser.initParserOpts dflags
      pad4 s = replicate (4 - length s) '0' ++ s
      escapeChar c = case c of
        '"' -> "\\\""
        '\\' -> "\\\\"
        '\n' -> "\\n"
        '\r' -> "\\r"
        '\t' -> "\\t"
        _ -> if c < ' ' then "\\u" ++ pad4 (Numeric.showHex (Data.Char.ord c) "") else [c]
      escape s = concatMap escapeChar s
      quote s = "\"" ++ escape s ++ "\""
      slice source line column endLine endColumn =
        let ls = lines source
            first = ls !! (line - 1)
        in if line == endLine
             then take (endColumn - column) (drop (column - 1) first)
             else drop (column - 1) first
               ++ concatMap (\n -> "\n" ++ ls !! n) [line .. endLine - 2]
               ++ "\n" ++ take (endColumn - 1) (ls !! (endLine - 1))
      unlitLine l = case l of
        '>' : rest -> ' ' : rest
        _ -> ""
      unlit source = unlines (map unlitLine (lines source))
      readComments path = do
        raw <- readFile path
        let source = if System.FilePath.takeExtension path == ".lhs" then unlit raw else raw
            buffer = GHC.Data.StringBuffer.stringToStringBuffer source
            start = GHC.Types.SrcLoc.mkRealSrcLoc (GHC.Data.FastString.mkFastString path) 1 1
            parsed = GHC.Parser.Lexer.unP (GHC.Parser.Lexer.initParserState opts buffer start) (do
              _ <- GHC.Parser.Lexer.parseModule
              GHC.Parser.Lexer.getComments)
        case parsed of
          GHC.Parser.Lexer.POk _ comments -> return (path, [ (line, column, text) |
            GHC.Types.SrcLoc.L (GHC.Types.SrcLoc.RealSrcSpan span _) comment <- reverse comments,
            let line = GHC.Types.SrcLoc.srcSpanStartLine span
                column = GHC.Types.SrcLoc.srcSpanStartCol span
                endLine = GHC.Types.SrcLoc.srcSpanEndLine span
                endColumn = GHC.Types.SrcLoc.srcSpanEndCol span
                text = slice source line column endLine endColumn,
            not (line == 1 && take 2 text == "#!") ])
          _ -> ioError (userError (path ++ ": cannot parse Haskell source"))
      renderComments (path, comments) = [ "{\"path\":" ++ quote path ++ ",\"line\":" ++ show line ++ ",\"column\":" ++ show column ++ ",\"text\":" ++ quote text ++ "}" | (line, column, text) <- comments ]
      renderDocument results = "{\"version\":1,\"files\":[" ++ Data.List.intercalate "," (map (quote . fst) results) ++ "],\"comments\":[" ++ Data.List.intercalate "," (concatMap renderComments results) ++ "]}"
  paths <- Control.Monad.IO.Class.liftIO System.Environment.getArgs
  results <- Control.Monad.IO.Class.liftIO (mapM readComments paths)
  Control.Monad.IO.Class.liftIO (putStrLn (renderDocument results)))`;

export function haskellCommentSourceCommand(ghc: string = "ghc"): string[] {
  return [ghc, "-package", "ghc", "-e", HASKELL_COMMENT_SOURCE_SCRIPT];
}

export function haskellCommentSource(ghc: string = "ghc"): CommentSourceConfig {
  return { kind: "external", command: haskellCommentSourceCommand(ghc), canary: HASKELL_COMMENT_SOURCE_CANARY };
}
