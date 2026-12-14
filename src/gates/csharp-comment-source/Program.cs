using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

var files = new List<string>();
var comments = new List<object>();
foreach (var path in args)
{
    var source = File.ReadAllText(path);
    var tree = CSharpSyntaxTree.ParseText(source, path: path);
    files.Add(path);
    foreach (var trivia in tree.GetRoot().DescendantTrivia(descendIntoTrivia: true))
    {
        if (!IsComment(trivia)) continue;
        var start = tree.GetLineSpan(trivia.FullSpan).StartLinePosition;
        comments.Add(new
        {
            path,
            line = start.Line + 1,
            column = start.Character + 1,
            text = trivia.ToFullString().TrimEnd('\r', '\n'),
        });
    }
}

Console.WriteLine(JsonSerializer.Serialize(new { version = 1, files, comments }));

static bool IsComment(SyntaxTrivia trivia)
{
    return trivia.IsKind(SyntaxKind.SingleLineCommentTrivia)
        || trivia.IsKind(SyntaxKind.MultiLineCommentTrivia)
        || trivia.IsKind(SyntaxKind.SingleLineDocumentationCommentTrivia)
        || trivia.IsKind(SyntaxKind.MultiLineDocumentationCommentTrivia);
}
