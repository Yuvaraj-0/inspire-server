import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const userSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, minlength: 6 }, // ← remove required (Google users have no password)
    suspended: Boolean,
    sellerHelpEnabled: { type: Boolean, select: false },
    sessionVersion: {type:Number, default:0},
    platformRole: {type:String, enum:['owner','support','finance','analyst']},
    platformFactor: {type:String,select:false},
    factorStep: {type:Number,select:false},
    recoveryCodes: {type:[String],select:false,default:undefined},
    verifiedAt: Date,
    accountChallenge: {type:String,select:false},
    challengeUntil: {type:Date,select:false},
    googleId: { type: String, default: null }, // ← ADD
    role: { type: String, enum: ['admin', 'user'], default: 'user' },
  },
  { timestamps: true }
);

// A single, pinned bootstrap owner cannot be demoted via the staff API.
userSchema.index({platformRole:1},{unique:true,partialFilterExpression:{platformRole:'owner'}});
userSchema.index({createdAt:-1});
userSchema.index({accountChallenge:1},{sparse:true});
userSchema.set('toObject',{transform:(_,doc)=>{for(const key of ['platformFactor','recoveryCodes','factorStep','accountChallenge','challengeUntil','password'])delete doc[key];return doc;}});
// Hash password before saving — skip if no password (Google user)
userSchema.pre('save', async function () {
  if (!this.isModified('password') || !this.password) return; // ← ADD !this.password check
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.matchPassword = function (plain) {
  return bcrypt.compare(plain, this.password);
};

userSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret._id;
    delete ret.__v;
    for (const key of ['platformFactor','recoveryCodes','factorStep','accountChallenge','challengeUntil','password','platformRole','sessionVersion','suspended']) delete ret[key];
  },
});

export default mongoose.model('User', userSchema);
