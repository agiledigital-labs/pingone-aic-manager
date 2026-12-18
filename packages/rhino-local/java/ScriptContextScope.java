import java.util.ArrayList;
import java.util.List;
import javax.script.Bindings;
import javax.script.Bindings;
import javax.script.ScriptContext;
import javax.script.SimpleScriptContext;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.NativeObject;
import org.mozilla.javascript.Scriptable;
import org.mozilla.javascript.Wrapper;

/**
 * The scope object scripts run in, over a JSR-223 {@code ScriptContext}.
 *
 * <p>Implements {@link Scriptable} only — not {@code ScriptableObject} and not
 * {@code ConstProperties}. That is the lever for top-level {@code const}:
 * Rhino's {@code putConstProperty} silently drops the initializer when the
 * scope is not {@code ConstProperties}, after {@code defineConstProperty} has
 * already {@code put} {@code Undefined}. Decision-node scripts therefore read
 * top-level {@code const} back as {@code undefined}.
 */
final class ScriptContextScope implements Scriptable {

  private final ScriptContext scriptContext;
  private final Bindings initialEngine;
  private Scriptable prototype;
  private Scriptable parentScope;

  ScriptContextScope(ScriptContext scriptContext) {
    if (scriptContext == null) {
      throw new IllegalArgumentException("scriptContext");
    }
    this.scriptContext = scriptContext;
    this.initialEngine = scriptContext.getClass() == SimpleScriptContext.class
        ? scriptContext.getBindings(ScriptContext.ENGINE_SCOPE) : null;
  }

  /** Data-only lookups are safe while the context still uses its own engine bindings. */
  boolean hasDefaultBindings() {
    return initialEngine != null && scriptContext.getBindings(ScriptContext.ENGINE_SCOPE) == initialEngine
        && scriptContext.getBindings(ScriptContext.GLOBAL_SCOPE) == null;
  }

  /** Used only after {@link #hasDefaultBindings} established the backing map. */
  boolean hasEngineBinding(String name, Object expected) {
    return initialEngine.get(name) == expected;
  }

  @Override
  public String getClassName() {
    return "ScriptContextScope";
  }

  @Override
  public boolean has(String name, Scriptable start) {
    return scriptContext.getAttributesScope(name) != -1;
  }

  @Override
  public boolean has(int index, Scriptable start) {
    return false;
  }

  @Override
  public Object get(String name, Scriptable start) {
    int scope = scriptContext.getAttributesScope(name);
    if (scope != -1) {
      Object value = scriptContext.getAttribute(name, scope);
      return Context.javaToJS(value, this);
    }
    return Scriptable.NOT_FOUND;
  }

  @Override
  public Object get(int index, Scriptable start) {
    return Scriptable.NOT_FOUND;
  }

  private java.util.Set<String> sealedNames = java.util.Collections.emptySet();

  /**
   * After the preamble: the harness's own globals -- every {@code __rhinoLocal…} name defined by
   * then -- become read-only and permanent to the script, as a non-writable property is in sloppy
   * mode: an assignment or delete is ignored. A script that rebinds a harness helper must not be
   * able to turn a harness fault into an ordinary error it catches. Names a script declares later
   * (the AIC-lane wrapper's own {@code __rhinoLocalOutcome}) stay ordinary variables.
   */
  void sealHarnessGlobals() {
    java.util.Set<String> names = new java.util.HashSet<>();
    for (int scope : scriptContext.getScopes()) {
      javax.script.Bindings bindings = scriptContext.getBindings(scope);
      if (bindings == null) {
        continue;
      }
      for (String name : bindings.keySet()) {
        if (name.startsWith("__rhinoLocal")) {
          names.add(name);
        }
      }
    }
    sealedNames = names;
  }

  private final java.util.Map<String, org.mozilla.javascript.Function> guardedBindings =
      new java.util.HashMap<>();

  /** A context can refuse unmeasured writes to a seeded scalar binding. */
  void guardBinding(String name, org.mozilla.javascript.Function fault) {
    guardedBindings.put(name, fault);
  }

  private void checkBindingWrite(String name) {
    org.mozilla.javascript.Function fault = guardedBindings.get(name);
    if (fault != null) {
      fault.call(Context.getCurrentContext(), this, this, new Object[0]);
    }
  }

  private boolean sealed(String name) {
    return sealedNames.contains(name);
  }

  @Override
  public void put(String name, Scriptable start, Object value) {
    if (sealed(name)) {
      return;
    }
    checkBindingWrite(name);
    int scope = scriptContext.getAttributesScope(name);
    if (scope == -1) {
      scope = ScriptContext.ENGINE_SCOPE;
    }
    if (value instanceof Wrapper) {
      value = ((Wrapper) value).unwrap();
    }
    scriptContext.setAttribute(name, value, scope);
  }

  @Override
  public void put(int index, Scriptable start, Object value) {
    // AM no-ops integer keys.
  }

  @Override
  public void delete(String name) {
    if (sealed(name)) {
      return;
    }
    checkBindingWrite(name);
    int scope = scriptContext.getAttributesScope(name);
    if (scope != -1) {
      scriptContext.removeAttribute(name, scope);
    }
  }

  @Override
  public void delete(int index) {
    // AM no-ops integer keys.
  }

  @Override
  public Scriptable getPrototype() {
    return prototype;
  }

  @Override
  public void setPrototype(Scriptable prototype) {
    this.prototype = prototype;
  }

  @Override
  public Scriptable getParentScope() {
    return parentScope;
  }

  @Override
  public void setParentScope(Scriptable parentScope) {
    this.parentScope = parentScope;
  }

  @Override
  public Object[] getIds() {
    List<Object> ids = new ArrayList<Object>();
    for (Integer scope : scriptContext.getScopes()) {
      Bindings bindings = scriptContext.getBindings(scope.intValue());
      // AM does not null-check; SimpleScriptContext's GLOBAL_SCOPE starts null.
      if (bindings != null) {
        ids.addAll(bindings.keySet());
      }
    }
    return ids.toArray();
  }

  @Override
  public Object getDefaultValue(Class<?> hint) {
    return NativeObject.getDefaultValue(this, hint);
  }

  @Override
  public boolean hasInstance(Scriptable instance) {
    Scriptable proto = instance.getPrototype();
    while (proto != null) {
      if (proto.equals(this)) {
        return true;
      }
      proto = proto.getPrototype();
    }
    return false;
  }
}
