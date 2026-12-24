// Help-only CLI for the Windows smoke test. Never execute a model command.
public class Fixture {
    public static int Main(string[] args) {
        if (args.Length != 1 || args[0] != "--help") return 2;
        System.Console.WriteLine("exec");
        return 0;
    }
}
