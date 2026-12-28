import org.mozilla.javascript.BaseFunction;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.Function;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.ScriptableObject;
import org.mozilla.javascript.Undefined;

/**
 * {@code (path, object, refuse)}: makes a call to a member {@code object} does not have a named
 * harness fault, on it, on the plain objects nested in it and on every object with methods of its
 * own that one of its methods returns. What the refusal says is the runtime's
 * ({@code __rhinoLocalGuardService} in {@code runtime.cjs}, which has the reasons and the limits).
 *
 * <p>In Java because every script of a journey guards about 150 members before it runs, and the
 * same walk in interpreted JavaScript was a third of the script's time. Defined for the preamble
 * only; the runtime captures it.
 *
 * <p>A callback that a guarded method runs ({@code requestHeaders.forEach}) uses the Java stack, as
 * one of {@code Array.prototype.forEach} does. So a script that nests some 500 of them inside each
 * other ends in the harness's stack-overflow fault, and not in an error the script can catch.
 */
final class ServiceGuard extends BaseFunction {
  static final String NAME = "__rhinoLocalServiceGuardHost";
  private static final String HOOK = "__noSuchMethod__";

  @Override
  public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
    guard(ScriptableObject.getTopLevelScope(scope), Context.toString(args[0]), args[1], (Function) args[2]);
    return Undefined.instance;
  }

  private static void guard(Scriptable top, String path, Object value, Function refuse) {
    if (!plain(value)) return;
    ScriptableObject object = (ScriptableObject) value;
    if (object.has(HOOK, object)) return;
    Object[] ids = object.getAllIds();
    object.defineProperty(HOOK, new Hook(top, path, refuse), ScriptableObject.DONTENUM);
    for (Object id : ids) {
      if (!(id instanceof String)) continue;
      String name = (String) id;
      if (accessor(object, name)) continue;
      Object member = object.get(name, object);
      int attributes = object.getAttributes(name);
      if (member instanceof Function) {
        boolean fixed = (attributes & ScriptableObject.READONLY) != 0;
        if (fixed && (attributes & ScriptableObject.PERMANENT) != 0 || hasMembers((Function) member)) continue;
        if (fixed) object.setAttributes(name, attributes & ~ScriptableObject.READONLY);
        object.put(name, object, new Guarded(top, path + "." + name + "()", (Function) member, refuse));
        if (fixed) object.setAttributes(name, attributes);
      } else if ((attributes & ScriptableObject.DONTENUM) == 0) {
        guard(top, path + "." + name, member, refuse);
      }
    }
  }

  private static boolean plain(Object value) {
    return value instanceof ScriptableObject && "Object".equals(((ScriptableObject) value).getClassName());
  }

  private static boolean accessor(ScriptableObject object, String name) {
    return half(object, name, false) || half(object, name, true);
  }

  /** Rhino answers undefined, not null, for a data property. */
  private static boolean half(ScriptableObject object, String name, boolean setter) {
    Object found = object.getGetterOrSetter(name, 0, object, setter);
    return found != null && found != Undefined.instance;
  }

  /** A function with members of its own, or a constructor: a wrapper would lose them. */
  private static boolean hasMembers(Function method) {
    if (method.getIds().length > 0) return true;
    Object prototype = ScriptableObject.getProperty(method, "prototype");
    return prototype instanceof ScriptableObject && ((ScriptableObject) prototype).getAllIds().length > 1;
  }

  private abstract static class Member extends BaseFunction {
    final Scriptable top;
    final String path;
    final Function refuse;

    Member(Scriptable top, String path, Function refuse) {
      this.top = top;
      this.path = path;
      this.refuse = refuse;
      setParentScope(top);
      setPrototype(ScriptableObject.getFunctionPrototype(top));
    }
  }

  /** What the engine calls, with the name, for a call to a member that is not a function. */
  private static final class Hook extends Member {
    Hook(Scriptable top, String path, Function refuse) {
      super(top, path, refuse);
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      return refuse.call(cx, top, top, new Object[] {path, thisObj, args.length > 0 ? args[0] : Undefined.instance});
    }
  }

  /**
   * The method, with whatever harness object it returns guarded too. Only an object carrying
   * methods of its own is one: a record or a parsed body is plain data, where a missing method is
   * the script's own TypeError.
   */
  private static final class Guarded extends Member {
    private final Function method;

    Guarded(Scriptable top, String path, Function method, Function refuse) {
      super(top, path, refuse);
      this.method = method;
    }

    @Override
    public Object call(Context cx, Scriptable scope, Scriptable thisObj, Object[] args) {
      Object result = method.call(cx, scope, thisObj, args);
      if (!plain(result)) return result;
      ScriptableObject object = (ScriptableObject) result;
      for (Object id : object.getAllIds()) {
        if (id instanceof String && !accessor(object, (String) id) && object.get((String) id, object) instanceof Function) {
          guard(top, path, result, refuse);
          break;
        }
      }
      return result;
    }
  }
}
